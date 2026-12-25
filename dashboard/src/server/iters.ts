/** iters.ts — 每轮训练指标聚合 + eval 汇总（由 monitor/iters.ts 迁入，§3.4 #5；
 *  类型移居 ui/view.ts 单一源，本层只留实现）。api.ts 与 pool 共用。 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import type {
  EvalGameClass,
  EvalGameRow,
  EvalGamesData,
  EvalRoundOption,
  EvalSummary,
  IterActuals,
  IterRotation,
  IterRow,
  IterVolume,
  IterVolumeStage,
  IterWire,
  PairedCompare,
  PairedReferee,
} from '../web/view'
import {
  BEHAVIOR_METRIC_KEYS,
  BEHAVIOR_METRICS,
  computeMetricStats,
  type MetricStats,
} from '../web/view'
import { mcnemarP, pairedVerdict } from '../../../tools/eval/mcnemar'
import { STAGES } from '../../../src/config/stages'
import { isArenaId, resolveArenaStage } from '../../../src/nn/arena-ladder'
import { parseJsonc } from '../core/jsonc'
import { curriculaDir, NN_TRAINING } from '../core/paths'
import { readAnchor, readChunkLines } from './pool-history'

// ---------------- M0 传输账（iteration 事件的 `wire` 子字典） ----------------

/** 数值兜底：数字才收，其余（含 JSON null / 字符串）统一 null。
 *  为什么严格：`wire` 是**对账**口径，把 `"12"` 之类的字符串 "12" 转成 12
 *  会掩盖上游写端 bug（与 ppo_sec 这类展示字段的 Number() 宽松口径不同）。 */
function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

/** iteration 行 → 传输账视图；无 `wire` 键（旧账本）= null。
 *
 *  worker 子字典只保留数字项：探针/对账要的是「字节到哪去了」，键集不固定
 *  （M0/M2 先后加过键），故不白名单硬编码 —— 新增键自动可见，UI 逐项列出。 */
export function parseIterWire(raw: unknown): IterWire | null {
  // 数组也是 typeof 'object'：`wire: []` 是写端写坏了，不是「空账」——若放行会渲染成
  // 一整块「—」，看起来像「这轮没量到字节」而不是「这个字段本身坏了」。
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const w = raw as Record<string, unknown>
  const worker: Record<string, number | null> = {}
  const ww = w.worker
  if (ww && typeof ww === 'object') {
    for (const [k, v] of Object.entries(ww as Record<string, unknown>)) {
      const n = numOrNull(v)
      if (n !== null) worker[k] = n
    }
  }
  return {
    upBytes: numOrNull(w.up_bytes),
    upSec: numOrNull(w.up_sec),
    packSec: numOrNull(w.pack_sec),
    downBytes: numOrNull(w.down_bytes),
    downSec: numOrNull(w.down_sec),
    blobsMiss: numOrNull(w.blobs_miss),
    protocol: strOrNull(w.protocol),
    edgeIp: strOrNull(w.edge_ip),
    slim: typeof w.slim === 'boolean' ? w.slim : null,
    rolloutSrc: strOrNull(w.rollout_src),
    worker: Object.keys(worker).length > 0 ? worker : null,
  }
}

// ---------------- 采样子集（窗口）与分关采集账（plan/it-stage-ratation §9） ----------------

/** 整数才收（与 `numOrNull` 同口径：字符串数字不算——那是写端 bug，不该被读面掩盖）。 */
function intOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null
}

/** 整数数组；非数组或含非整数项 ⇒ null（不半渲染）。 */
function intList(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null
  const out: number[] = []
  for (const x of v) {
    const n = intOrNull(x)
    if (n === null) return null
    out.push(n)
  }
  return out
}

/** `rotation` 子字典 → 窗口读数；缺键/坏形状 ⇒ null。
 *
 *  读面**只搬运**、不重算：控制台 import 不到 `nn-training/`，而重算需要课程配置 +
 *  `rotate_seed`（都不在账本里）——那会是第二条真相。 */
export function parseIterRotation(raw: unknown): IterRotation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const mode = strOrNull(r.mode)
  const window = intList(r.window)
  const all = intOrNull(r.all)
  if (!mode || !window || all === null) return null
  return {
    mode,
    perIt: intOrNull(r.per_it) ?? 0,
    pinned: intList(r.pinned) ?? [],
    all,
    window,
  }
}

/** `volume_stage_stats` → 分关采集账；缺 `stages` 或一关都读不出 ⇒ null。
 *
 *  口径：`stages` 的**键就是本轮窗口**（`_volume_stages(it)` 是三条腿共用的那一份）——
 *  所以控制台不需要「关集」这第二个字段。逐关 `shortfall` 由 `quota − collected` 现算
 *  （账本里那份只含未达标的关，是同一个数）。 */
export function parseIterVolume(raw: unknown): IterVolume | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const v = raw as Record<string, unknown>
  const rawStages = v.stages
  if (!rawStages || typeof rawStages !== 'object' || Array.isArray(rawStages)) return null
  const quota = intOrNull(v.quota)
  const stages: IterVolumeStage[] = []
  for (const [k, val] of Object.entries(rawStages as Record<string, unknown>)) {
    const stage = Number(k)
    if (!Number.isInteger(stage)) continue
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const s = val as Record<string, unknown>
    const collected = intOrNull(s.collected)
    if (collected === null) continue // 没这一格 = 不是分关账（不编 0）
    stages.push({
      stage,
      collected,
      quota,
      games: intOrNull(s.games),
      capGames: intOrNull(s.cap_games),
      estS: intOrNull(s.est_s),
      shortfall: quota === null ? null : Math.max(0, quota - collected),
    })
  }
  if (stages.length === 0) return null
  stages.sort((a, b) => a.stage - b.stage)
  return {
    rule: strOrNull(v.rule),
    quota,
    estSrc: strOrNull(v.est_src),
    halted: typeof v.halted === 'boolean' ? v.halted : null,
    stages,
  }
}

// ---------------- 每轮实际值（it{N}/**/manifest.json 聚合） ----------------

/** 聚合某一轮的真实终局值：递归扫 it{N} 下全部 shard 的 manifest.json。
 *
 * - 按 (stage,seed) 去重：fan-out 竞速副本会重复写盘，取 nSamples 最大者。
 * - 跳过 local-eval：干净评估局不是 rollout 局。
 * - 无任何 manifest / it 目录不存在（已被轮转删除）→ null。 */
/** 玩家满额 HP（pool 模型 L0）：armor 50 × PLAYER_HP_MULT 1.05 × HP_SCALE 5 = 263。
 *  hard/chaos/relax 走 DEFAULT_RULES（combatModel=pool）；classic instant 为 100，
 *  训练课程几乎全是 hard → 统一 263（与 c4-dodge「剩 119/263」口径一致）。 */
const PLAYER_MAX_HP = Math.round(50 * 1.05 * 5) // 263
/** 课程起命兜底（课程文件读不到时）：curricula 普遍 `lives: 1`，但 z4 等关卡是 3。 */
const ASSUMED_START_LIVES = 1

/** 课程起命缓存：`curricula/<course>.jsonc` 的 `lives`（A 类语料字段，开课后不会热改）。 */
const courseStartLives = new Map<string, number>()

/** 课程起命。
 *
 *  **为什么必须读课程**：eval 行**不落 `startLives`**（只有 rollout 单局 manifest 有）——
 *  缺它就一律按 1 命算，三命关的残血容量小 3 倍、承伤/杀 的分母也小 3 倍（2026-11-02
 *  用户报障：z4-pick-approach 的 eval 残血 <5%）。`lives` 是课程数据行，比逐行字段更可靠。
 *  读不到（课程已删/目录名不是课程名）⇒ `ASSUMED_START_LIVES`（= 旧行为）。 */
export function loadCourseStartLives(course: string): number {
  const hit = courseStartLives.get(course)
  if (hit !== undefined) return hit
  let lives = ASSUMED_START_LIVES
  try {
    const p = join(curriculaDir(), `${course}.jsonc`)
    if (existsSync(p)) {
      const cur = parseJsonc(readFileSync(p, 'utf8')) as { lives?: unknown }
      const n = Number(cur.lives)
      if (Number.isFinite(n) && n > 0) lives = n
    }
  } catch {
    /* unreadable curriculum → 兜底 */
  }
  courseStartLives.set(course, lives)
  return lives
}

/** 自定义关 2000+i 的敌数：curricula/<course>.jsonc → level → levels/<level>.jsonc stages[i].count。
 *  按课缓存；失败返回 null（不拖垮聚合）。 */
const courseEnemyByStage = new Map<string, Map<number, number>>()

function loadCourseCustomEnemies(course: string): Map<number, number> {
  const hit = courseEnemyByStage.get(course)
  if (hit) return hit
  const out = new Map<number, number>()
  courseEnemyByStage.set(course, out)
  try {
    const curPath = join(curriculaDir(), `${course}.jsonc`)
    if (!existsSync(curPath)) return out
    const cur = parseJsonc(readFileSync(curPath, 'utf8')) as { level?: string }
    const level = String(cur.level ?? '')
    if (!level) return out
    const lvPath = join(NN_TRAINING, 'levels', `${level}.jsonc`)
    if (!existsSync(lvPath)) return out
    const lv = parseJsonc(readFileSync(lvPath, 'utf8')) as {
      stages?: Array<{ count?: number; forces?: string }>
    }
    const stages = Array.isArray(lv.stages) ? lv.stages : []
    stages.forEach((st, i) => {
      const c = Number(st.count)
      const enemy =
        Number.isFinite(c) && c > 0 ? c : typeof st.forces === 'string' ? st.forces.length : null
      if (enemy != null && enemy > 0) out.set(2000 + i, enemy)
    })
  } catch {
    /* unreadable curriculum → empty map */
  }
  return out
}

/** 关卡敌数：manifest `enemyTotal` 优先；否则 stage id 反查（经典关 / arena / 自定义关）。 */
function resolveEnemyTotal(
  stageId: number,
  fromManifest?: number | null,
  course?: string,
): number | null {
  if (typeof fromManifest === 'number' && Number.isFinite(fromManifest) && fromManifest > 0) {
    return fromManifest
  }
  try {
    if (isArenaId(stageId)) {
      // 自定义关 2000+ 先走课程 level；arena-ladder 的 1000+n 再走 ARENA_LADDER。
      if (stageId >= 2000 && course) {
        const custom = loadCourseCustomEnemies(course).get(stageId)
        if (custom != null) return custom
      }
      const st = resolveArenaStage(stageId)
      if (!st) return null
      return st.enemyCount ?? st.enemies?.length ?? null
    }
    const st = STAGES[stageId]
    if (!st) return null
    return st.enemyCount ?? st.enemies?.length ?? null
  } catch {
    return null
  }
}

/** traj 目录名 = 课程名（tmp/<course>）。 */
function courseFromTrajDir(trajDir: string): string {
  try {
    return basename(trajDir)
  } catch {
    return ''
  }
}

/** 该局剩余命数（含当前命）：startLives + 加命 − 阵亡；胜局至少 1（当前命还活着）。 */
function livesLeft(
  fields: { startLives?: number | null; puGotTank?: number | null; playerDeaths?: number | null },
  fallbackLives: number,
): number {
  const start =
    typeof fields.startLives === 'number' &&
    Number.isFinite(fields.startLives) &&
    fields.startLives > 0
      ? fields.startLives
      : fallbackLives
  const tank = typeof fields.puGotTank === 'number' ? fields.puGotTank : 0
  const deaths = typeof fields.playerDeaths === 'number' ? fields.playerDeaths : 0
  return Math.max(1, start + tank - deaths)
}

/** 每杀承伤的分母（用户 2026-09-16：命数 × 满额单命 HP）。 */
function dmgPerKillCapacity(startLives?: number | null): number {
  const lives =
    typeof startLives === 'number' && Number.isFinite(startLives) && startLives > 0
      ? startLives
      : ASSUMED_START_LIVES
  return lives * PLAYER_MAX_HP
}

/** 当前命剩余 hp。
 *  · 有 `playerHpRatio`（终局 hp/满血；eval 行全有）→ 直接换算，**精确**；
 *  · 没有（rollout 逐局画像不带血条）→ `满血 − 整局承伤`：整局承伤 ≥ 当前命承伤
 *    ⇒ 这是**下限**（只少不多；单命且零阵亡局恰为精确值）。 */
function currentLifeHp(m: { playerHpRatio?: number; playerDamageTaken?: number }): number {
  if (typeof m.playerHpRatio === 'number' && Number.isFinite(m.playerHpRatio)) {
    const r = m.playerHpRatio < 0 ? 0 : m.playerHpRatio > 1 ? 1 : m.playerHpRatio
    return r * PLAYER_MAX_HP
  }
  return Math.max(0, PLAYER_MAX_HP - (m.playerDamageTaken ?? 0))
}

/**
 * 胜局残血（hp）= (剩余命数 − 1) × 满血 + 当前命 hp。
 *
 * **口径（2026-11-02 用户报障后订正）**：100% = **一条命**的血量——三命关一局最多剩
 * 3 条命 ⇒ 200%+。旧实现 `剩余命数×满血 − 整局承伤` 两处错：
 *   ① `playerDamageTaken` 是**整局累计**（跨命），而容量里已按阵亡扣掉整条命 ⇒ 阵亡前
 *      那条命的扣血被扣第二遍，胜局残血被压到接近 0；
 *   ② eval 行缺 `startLives` ⇒ 再按 1 命的容量归一 = 个位数百分比。
 * 仅胜局（stage_clear）计入；缺 `playerDamageTaken` 返回 null（不编数字）。
 */
function residualHpFromFields(
  m: {
    outcome?: unknown
    playerDamageTaken?: number
    playerDeaths?: number
    puGotTank?: number
    startLives?: number
    playerHpRatio?: number
  },
  fallbackLives: number,
): number | null {
  const outcome = String((m.outcome ?? '') as string)
  if (outcome && outcome !== 'stage_clear') return null
  if (typeof m.playerDamageTaken !== 'number' || !Number.isFinite(m.playerDamageTaken)) {
    return null
  }
  const spare = livesLeft(m, fallbackLives) - 1
  return Math.max(0, Math.round(spare * PLAYER_MAX_HP + currentLifeHp(m)))
}

/** 胜局残血占**单命满血**的比例（1 = 满一条命；三命全在 = 3）；null = 不可计算。 */
function residualHpPctFromFields(
  m: {
    outcome?: unknown
    playerDamageTaken?: number
    playerDeaths?: number
    puGotTank?: number
    startLives?: number
    playerHpRatio?: number
  },
  fallbackLives: number,
): number | null {
  const hp = residualHpFromFields(m, fallbackLives)
  if (hp === null) return null
  return hp / PLAYER_MAX_HP
}

/**
 * 从 eval 行 / rollout manifest 推导「掉落数」（power-ups spawned）。
 * 优先级：显式 `powerUpsSpawned` → `puSpawn*` 分项之和（可能漏同 tick 拾取）→
 * `dims.loot` 比值反推（collected/value）→ 不可推导返回 null。
 *
 * 取数一律走 `evalMetricValue`（快照优先）：云机实时体只平铺白名单键，`powerUpsSpawned`
 * 与 `puSpawn*` 都只活在 `metricValues` 里（2026-11-11 o2-reflex 报障：顶层缺键 ⇒ 退回
 * `dims.loot` 比值 ⇒ 掉落数被写成拾取数）。
 */
function puSpawnFromRow(r: Record<string, unknown>): number | null {
  const explicit = evalMetricValue(r, 'powerUpsSpawned')
  if (explicit != null) return explicit
  const sum =
    (evalMetricValue(r, 'puSpawnBomb') ?? 0) +
    (evalMetricValue(r, 'puSpawnTank') ?? 0) +
    (evalMetricValue(r, 'puSpawnFreeze') ?? 0) +
    (evalMetricValue(r, 'puSpawnShield') ?? 0) +
    (evalMetricValue(r, 'puSpawnStar') ?? 0)
  const collected = Number(r.powerUpsCollected ?? 0) || 0
  // 分项能解释拾取（或本局无拾取）时信任分项；collected>0 且分项=0 说明遥测不全，走比值。
  if (sum > 0 || collected === 0) return sum
  return spawnFromLootRatio(r, collected)
}

/** 从 dims.loot（eval_log 为标量；manifest 为 `{value,raw}`）反推 spawn；不可推 → null。 */
function spawnFromLootRatio(r: Record<string, unknown>, collected: number): number | null {
  const dims = r.dims
  let lootVal: number | null = null
  if (dims != null && typeof dims === 'object') {
    const loot = (dims as Record<string, unknown>).loot
    if (typeof loot === 'number') lootVal = loot
    else if (loot != null && typeof loot === 'object' && 'value' in loot) {
      const v = (loot as { value: unknown }).value
      lootVal = typeof v === 'number' ? v : null
    }
  }
  if (lootVal == null || !Number.isFinite(lootVal)) return collected > 0 ? null : 0
  if (lootVal > 0 && collected > 0) return Math.round(collected / lootVal)
  // loot=0：有掉落但未拾取——精确 spawn 数未知
  return null
}

export function readIterActuals(trajDir: string, iter: number): IterActuals | null {
  const course = courseFromTrajDir(trajDir)
  const itDir = join(trajDir, `it${iter}`)
  try {
    if (!existsSync(itDir)) return null
    const best = new Map<string, RawEntry>()
    const walk = (base: string, rel: string): void => {
      if (rel.split('/').length > 6) return
      let names: string[]
      try {
        names = readdirSync(join(base, rel), { withFileTypes: true }).map((d) => d.name)
      } catch {
        return
      }
      for (const name of names) {
        if (name === 'local-eval') continue
        const childRel = rel ? `${rel}/${name}` : name
        const p = join(base, childRel)
        let isDir
        try {
          isDir = statSync(p).isDirectory()
        } catch {
          continue
        }
        if (isDir) {
          walk(base, childRel)
          continue
        }
        if (name !== 'manifest.json') continue
        try {
          const ent = entryFromManifest(
            JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>,
            course,
          )
          if (!ent) continue
          const prev = best.get(`${ent.stage}:${ent.seed}`)
          if (!prev || ent.nSamples > prev.nSamples) best.set(`${ent.stage}:${ent.seed}`, ent)
        } catch {
          /* skip bad manifest */
        }
      }
    }
    walk(itDir, '')
    if (best.size === 0) return null
    return aggregateActuals([...best.values()])
  } catch {
    return null
  }
}

/** 一轮里一局的最小画像：manifest.json 与 per-game.json 两种来源的共同形状。 */
export interface RawEntry {
  stage: number
  seed: number
  nSamples: number
  kills: number
  pu: number
  /** 单局掉落数；null = 无法推导。 */
  puSpawn: number | null
  ticks: number
  residualHp: number | null
  residualPct: number | null
  /** outcome（stage_clear=胜局；null=manifest 未落盘）。 */
  outcome: string | null
  /** playerDamageTaken（全样本承伤，null=字段缺失 → 不计入承伤/杀）。 */
  dmgTaken: number | null
  /** 关卡敌数（manifest.enemyTotal 或 stage 反查；null=未知）。 */
  enemyTotal: number | null
  startLives: number | null
  /** metrics v16 的逐局终局快照（manifest/per-game 的 `metricValues`；旧画像 = null）。 */
  metricValues: Record<string, number> | null
}

/** 单局画像里的逐局指标快照。新画像写 `metricValues`；旧 manifest 仍从顶层同名列兜底。 */
function metricValuesFromRow(r: Record<string, unknown>): Record<string, number> | null {
  const out: Record<string, number> = {}
  const raw = r.metricValues ?? r.metric_values
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
  }
  for (const k of BEHAVIOR_METRIC_KEYS) {
    if (k in out) continue
    const v = r[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * 把一份「单局行」翻成 RawEntry（字段名与本机 manifest 一致；云机侧
 * `biz/reports.py::game_records` 逐字用的就是同一套名字，所以这里不需要翻译表）。
 * stage/seed 缺失或非数 ⇒ null（跳过该行）。
 */
function entryFromManifest(
  m: Record<string, unknown>,
  course: string | undefined,
): RawEntry | null {
  const stage = Number(m.stage)
  const seed = Number(m.seed)
  if (!Number.isFinite(stage) || !Number.isFinite(seed)) return null
  return {
    stage,
    seed,
    nSamples: Number(m.nSamples ?? 0),
    kills: Number(m.kills ?? 0) || 0,
    pu: Number(m.powerUpsCollected ?? 0) || 0,
    puSpawn: puSpawnFromRow(m),
    ticks: Number(m.ticks ?? 0) || 0,
    residualHp: residualHpFromFields(
      m,
      course ? loadCourseStartLives(course) : ASSUMED_START_LIVES,
    ),
    residualPct: residualHpPctFromFields(
      m,
      course ? loadCourseStartLives(course) : ASSUMED_START_LIVES,
    ),
    outcome: typeof m.outcome === 'string' && m.outcome.length > 0 ? m.outcome : null,
    dmgTaken:
      typeof m.playerDamageTaken === 'number' && Number.isFinite(m.playerDamageTaken)
        ? m.playerDamageTaken
        : null,
    enemyTotal: resolveEnemyTotal(
      stage,
      typeof m.enemyTotal === 'number' && Number.isFinite(m.enemyTotal) ? m.enemyTotal : null,
      course,
    ),
    startLives:
      typeof m.startLives === 'number' && Number.isFinite(m.startLives) ? m.startLives : null,
    metricValues: metricValuesFromRow(m),
  }
}

/** 同一 (stage,seed) 只留样本数最多的那条（重跑/续跑会留下多份 manifest）。 */
function pickBest(entries: RawEntry[]): RawEntry[] {
  const best = new Map<string, RawEntry>()
  for (const e of entries) {
    const k = `${e.stage}:${e.seed}`
    const prev = best.get(k)
    if (!prev || e.nSamples > prev.nSamples) best.set(k, e)
  }
  return [...best.values()]
}

/** 逐局画像 → 表上读数。两条腿（本机扫描 / 回传 per-game 文件）共用这一份。 */
function aggregateActuals(entries: RawEntry[]): IterActuals | null {
  if (entries.length === 0) return null
  let totalKills = 0
  let totalPU = 0
  let totalPUSpawn = 0
  let totalPUSpawnN = 0
  let totalTicks = 0
  let residualSum = 0
  let residualN = 0
  let residualPctSum = 0
  let residualPctN = 0
  // 胜局/败局耗时（ticks）与 承伤/杀（全样本，分子分母同口径）
  let winTickSum = 0
  let winN = 0
  let lossTickSum = 0
  let lossN = 0
  let dmgSum = 0
  let dmgKills = 0
  let dmgN = 0
  // 歼灭率：仅累计「知道敌数」的局（Σkills / ΣenemyTotal）
  let killRateKills = 0
  let killRateEnemies = 0
  let killRateN = 0
  let startLivesSum = 0
  let startLivesN = 0
  const metricValues = new Map<string, number[]>()
  for (const v of entries) {
    totalKills += v.kills
    totalPU += v.pu
    if (v.puSpawn != null) {
      totalPUSpawn += v.puSpawn
      totalPUSpawnN++
    }
    totalTicks += v.ticks
    if (v.residualHp !== null) {
      residualSum += v.residualHp
      residualN++
    }
    if (v.residualPct !== null) {
      residualPctSum += v.residualPct
      residualPctN++
    }
    if (v.outcome) {
      if (v.outcome === 'stage_clear' && v.ticks > 0) {
        winTickSum += v.ticks
        winN++
      } else if (v.outcome !== 'stage_clear' && v.ticks > 0) {
        lossTickSum += v.ticks
        lossN++
      }
    }
    // 承伤/杀：全样本、不区分胜负；分子分母同口径 = 仅累计带有 playerDamageTaken 的局。
    if (v.dmgTaken !== null) {
      dmgSum += v.dmgTaken
      dmgKills += v.kills
      dmgN++
    }
    if (v.enemyTotal != null && v.enemyTotal > 0) {
      killRateKills += v.kills
      killRateEnemies += v.enemyTotal
      killRateN++
    }
    if (v.startLives != null && v.startLives > 0) {
      startLivesSum += v.startLives
      startLivesN++
    }
    if (v.metricValues) {
      for (const [k, x] of Object.entries(v.metricValues)) {
        let xs = metricValues.get(k)
        if (!xs) {
          xs = []
          metricValues.set(k, xs)
        }
        xs.push(x)
      }
    }
  }
  const behaviorMetrics: Record<string, MetricStats> = {}
  for (const key of BEHAVIOR_METRIC_KEYS) {
    const st = computeMetricStats(metricValues.get(key) ?? [])
    if (st) behaviorMetrics[key] = st
  }
  const dmgPerKillAbs = dmgN > 0 && dmgKills > 0 ? +(dmgSum / dmgKills).toFixed(1) : null
  const meanStartLives = startLivesN > 0 ? startLivesSum / startLivesN : ASSUMED_START_LIVES
  return {
    games: entries.length,
    totalKills,
    totalPU,
    totalPUSpawn: totalPUSpawnN > 0 ? totalPUSpawn : null,
    avgTicks: Math.round(totalTicks / entries.length),
    avgResidualHp: residualN > 0 ? Math.round(residualSum / residualN) : null,
    avgWinTicks: winN > 0 ? Math.round(winTickSum / winN) : null,
    avgLossTicks: lossN > 0 ? Math.round(lossTickSum / lossN) : null,
    dmgPerKill: dmgPerKillAbs,
    killRate: killRateN > 0 && killRateEnemies > 0 ? killRateKills / killRateEnemies : null,
    dmgPerKillPct:
      dmgPerKillAbs != null ? dmgPerKillAbs / dmgPerKillCapacity(meanStartLives) : null,
    avgResidualHpPct: residualPctN > 0 ? residualPctSum / residualPctN : null,
    behaviorMetrics: Object.keys(behaviorMetrics).length > 0 ? behaviorMetrics : null,
  }
}

/**
 * 回传/导入腿的逐局画像入口：`it<N>/per-game.json`（云机 `remote/artifacts.py` 与
 * `remote/deliver_zip.py` 落盘，字段名与本机 manifest 一致）。
 * 文件缺席/为空/坏 JSON ⇒ null（交给 `readIterActuals` 的目录扫描）。
 */
function readPerGameFileEntries(trajDir: string, iter: number): RawEntry[] | null {
  try {
    const p = join(trajDir, `it${iter}`, PER_GAME_NAME)
    if (!existsSync(p)) return null
    const raw = JSON.parse(readFileSync(p, 'utf8')) as unknown
    if (!Array.isArray(raw) || raw.length === 0) return null
    const course = courseFromTrajDir(trajDir)
    const out: RawEntry[] = []
    for (const e of raw) {
      if (e == null || typeof e !== 'object') continue
      const ent = entryFromManifest(e as Record<string, unknown>, course)
      if (ent) out.push(ent)
    }
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

/**
 * 一轮的逐局读数：【耗时/击杀/残血/道具】那几列的数据源。
 * 优先随包/回传落盘的 `per-game.json`（云机腿），缺席时回落到本机/在线腿的
 * `manifest.json` 目录扫描；两路喂同一个 `aggregateActuals` ⇒ 两条腿列同口径。
 */
export function readRoundActuals(trajDir: string, iter: number): IterActuals | null {
  const fromFile = readPerGameFileEntries(trajDir, iter)
  if (fromFile) return aggregateActuals(pickBest(fromFile))
  return readIterActuals(trajDir, iter)
}

// ---------------- 实际值留底缓存（计算一次永久使用） ----------------
// keep_iters 一到，trainer 的 _rotate_cleanup 删旧 it{N} 目录；且 manifest 聚合是
// 递归目录扫描——每刷新都重算既慢又不必要。实际值是终局值、聚合一次不再变化。

export interface CachedActuals extends IterActuals {
  /** 该轮 iteration 事件的 time（防串门闩：同 iter 号不同轮 → 不采用缓存）。 */
  time: string
  /** 缓存 schema 版本：v2 = 自定义关敌数反查（2000+）已接入，killRate 可非 null。 */
  schemaV: number
}

/** 当前 actuals 缓存 schema 版本（门闩：旧缓存一律作废重建）。
 *  v3 = totalPUSpawn（道具掉落数）入聚合；
 *  v4 = 逐局画像改按 `it<N>/per-game.json` 优先（云机/回传跨腿）——旧缓存里那些
 *       「本机 manifest 扫出来的值」不能继续压住新落盘的画像文件；
 *  v5 = 残血口径订正（剩余命按满额计入 + 按单命满血归一，2026-11-02）——旧的
 *       「可支配容量占比」值不能继续压住新算法；
 *  v6 = 逐局指标快照（metricValues）进入 actuals。 */
const ACTUALS_SCHEMA_V = 6

/** 逐局压缩画像的落盘名（回传/导入腿：`<课程>/it<N>/per-game.json`）。 */
const PER_GAME_NAME = 'per-game.json'

function actualsCachePath(trajDir: string): string {
  return join(trajDir, '.pool-actuals-cache.json')
}

/** 内容版：冷存包里的 `.pool-actuals-cache.json` 文本（同一套 schema 门闩）。 */
export function parseActualsCacheText(text: string): Map<number, CachedActuals> {
  const out = new Map<number, CachedActuals>()
  try {
    const raw = JSON.parse(text) as Record<string, CachedActuals>
    for (const [k, v] of Object.entries(raw)) {
      const it = Number(k)
      if (
        Number.isInteger(it) &&
        it >= 0 &&
        v &&
        typeof v.time === 'string' &&
        typeof v.games === 'number' &&
        typeof v.totalKills === 'number' &&
        typeof v.totalPU === 'number' &&
        typeof v.avgTicks === 'number' &&
        // schema 版本门闩：缺 schemaV 或版本过旧 → 作废重建。
        // v2 = 自定义关敌数反查 + 百分比字段；v3 = totalPUSpawn 掉落数。
        'schemaV' in v &&
        Number((v as CachedActuals).schemaV) >= ACTUALS_SCHEMA_V &&
        'killRate' in v &&
        'dmgPerKillPct' in v &&
        'avgResidualHpPct' in v &&
        'totalPUSpawn' in v &&
        'behaviorMetrics' in v
      ) {
        out.set(it, v)
      }
    }
  } catch {
    /* 缺失/损坏 → 空缓存重建 */
  }
  return out
}

function loadActualsCache(trajDir: string): Map<number, CachedActuals> {
  try {
    return parseActualsCacheText(readFileSync(actualsCachePath(trajDir), 'utf8'))
  } catch {
    return new Map()
  }
}

function saveActualsCache(trajDir: string, cache: Map<number, CachedActuals>): void {
  try {
    // 只留最近 500 轮，防无限增长。
    const obj: Record<string, CachedActuals> = {}
    for (const k of [...cache.keys()].sort((a, b) => b - a).slice(0, 500)) {
      const v = cache.get(k)
      if (v) obj[String(k)] = v
    }
    writeFileSync(actualsCachePath(trajDir), JSON.stringify(obj))
  } catch {
    /* 写失败不致命——下次渲染带新数据重试 */
  }
}

// ---------------- eval 时间戳：云机（UTC 钟）→ 本机时区 ----------------

/** `'YYYY-MM-DD HH:MM:SS'` 无时区戳 → 按 UTC 解析 → 本机时区**同一格式**。
 *  非该格式（空串 / 已带时区 / 别的写法）原样返回：宁可显示原值，也不猜。 */
function utcStampToLocal(stamp: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(stamp)
  if (!m) return stamp
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!))
  const p = (x: number): string => String(x).padStart(2, '0')
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  )
}

/** eval summary 行的 time 是否需要时区修正：`nodes` 含 `cloud` ⇒ 该行由云机（UTC 钟）写。
 *
 *  为什么按节点判而不是按时区字段判：`eval_track.py` 只写裸 `strftime("%Y-%m-%d %H:%M:%S")`，
 *  账本里没有时区信息；唯一可靠的痕迹是 `nodes` 里的 `"cloud"` 键（云机 `CLOUD_NODE`）。
 *  2026-10-06 生产数据 `tmp/x21-psh-a`：it10 summary `time=2026-10-05 21:39:04`、
 *  同轮本地 iteration `time=2026-10-06 05:39:00`（差 +8h），`nodes={"cloud":400}`。
 *  本机 / 老行（无 `nodes` 或其中无 `cloud`）→ 原样。 */
function evalStampLocal(time: string, nodes: unknown): string {
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) return time
  return 'cloud' in (nodes as Record<string, unknown>) ? utcStampToLocal(time) : time
}

// ---------------- 干净评估汇总（eval_log.jsonl） ----------------

/** 读取 eval_log.jsonl：eval_summary 按 iter 归并（同 iter 多条 = 断点续跑补评估
 *  后的重复落账，取最后一条 = 最新对账结果），并聚合该 (iter,wver) 的 event=eval
 *  逐局行。
 *
 *  it 序数语义：eval_summary.iter = N 评估的是第 N 轮 PPO 更新前的权重——即第 N 轮
 *  rollout 采样所用的同一权重。summary 可能晚到——按 iter 字段匹配，绝不按时间邻近。 */
/** 逐行喂给解析器（不 `split`：37MB 账本会裂成十几万个字符串/对象，旧实现踩过）。 */
export function forEachTextLine(text: string, onLine: (line: string) => void): void {
  let start = 0
  for (;;) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) {
      if (start < text.length) onLine(text.slice(start))
      return
    }
    onLine(text.slice(start, nl))
    start = nl + 1
    if (start >= text.length) return
  }
}

/**
 * eval 逐局指标取数：优先读实时体的 `metricValues` 快照，再回退顶层同名列。
 * 云机旧包没有快照，但白名单内的核心列仍在顶层；两条路都不编 0。
 */
function evalMetricValue(r: Record<string, unknown>, key: string): number | null {
  const raw = r.metricValues
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const v = (raw as Record<string, unknown>)[key]
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  const v = r[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** eval 汇总的解析内核：路径版（增量读）与冷存内容版共用同一份逐行摄入 + 归并语义。
 *  ★ 2026-11-23：聚合状态外置，`readEvalSummaries` 才能在同一份状态上续读新字节。 */
interface GameAgg {
  n: number
  ticks: number
  kills: number
  pu: number
  /** 掉落累计（可推导的局）与局数：`totalPUSpawn = ΣpuSpawn / puSpawnN>0`。 */
  puSpawn: number
  puSpawnN: number
  scoreSum: number
  scoreSqSum: number
  residualSum: number
  residualN: number
  /** 胜局累计耗时（ticks）与胜局数：「胜局耗时」口径（avgWinTicks）。 */
  winTicks: number
  winN: number
  /** 败局累计耗时（ticks）与败局数：「败局耗时」口径（avgLossTicks）。
   *  ⚠️ 该值高 = 清场停滞，不是"更会活"（见 EvalSummary.avgLossTicks 方向警告）。 */
  lossTicks: number
  lossN: number
  /** 全样本累计承伤（dmgPerKill 的分子）。 */
  dmg: number
  /** dmgPerKill 的**配套分母**（仅累计"行内有 playerDamageTaken"的那些局的 kills）与
   *  有效局数。分子分母必须同口径——否则老课程（eval_log 无该字段）会退化成假 0，
   *  或"分子只覆盖部分局、分母覆盖全部局"造成系统性低估。 */
  dmgKills: number
  dmgN: number
  /** 歼灭率分子分母（仅累计有 enemyTotal 的局）。 */
  killRateKills: number
  killRateEnemies: number
  killRateN: number
  /** 胜局残血占比累计（0–1）。 */
  residualPctSum: number
  residualPctN: number
  startLivesSum: number
  startLivesN: number
  /** 完整逐局指标的原始值（按 key 分组；统计量在 summary 合并时算）。 */
  metricValues: Map<string, number[]>
}

/** 解析状态：`out` = summary 行归并结果，`games` = 逐局聚合桶（同一 logPath 可跨调用续用）。 */
interface EvalSummaryState {
  course: string
  out: Map<number, EvalSummary>
  games: Map<number, Map<string, GameAgg>>
}

function createEvalSummaryState(course: string): EvalSummaryState {
  return { course, out: new Map(), games: new Map() }
}

/** 一行账本 → 聚合状态（全量 / 增量共用同一条路径，语义不会两边漂）。 */
function ingestEvalSummaryLine(state: EvalSummaryState, line: string): void {
  const { out, games, course } = state
  if (!line.trim()) return
  try {
    const r = JSON.parse(line) as Record<string, unknown>
    const iter = Number(r.iter ?? -1)
    if (!Number.isInteger(iter) || iter < 0) return
    if (r.event === 'eval') {
      const wver = String((r.wver ?? '') as string)
      if (!wver) return
      let byWver = games.get(iter)
      if (!byWver) {
        byWver = new Map()
        games.set(iter, byWver)
      }
      let agg = byWver.get(wver)
      if (!agg) {
        agg = {
          n: 0,
          ticks: 0,
          kills: 0,
          pu: 0,
          puSpawn: 0,
          puSpawnN: 0,
          scoreSum: 0,
          scoreSqSum: 0,
          residualSum: 0,
          residualN: 0,
          winTicks: 0,
          winN: 0,
          lossTicks: 0,
          lossN: 0,
          dmg: 0,
          dmgKills: 0,
          dmgN: 0,
          killRateKills: 0,
          killRateEnemies: 0,
          killRateN: 0,
          residualPctSum: 0,
          residualPctN: 0,
          startLivesSum: 0,
          startLivesN: 0,
          metricValues: new Map(),
        }
        byWver.set(wver, agg)
      }
      // 逐局指标：只收有限数值（缺键/None/字符串 = 无读数，不补 0）。
      for (const def of BEHAVIOR_METRICS) {
        const v = evalMetricValue(r, def.key)
        if (v != null) {
          let xs = agg.metricValues.get(def.key)
          if (!xs) {
            xs = []
            agg.metricValues.set(def.key, xs)
          }
          xs.push(v)
        }
      }
      const score = Number(r.score ?? 0)
      agg.n++
      agg.ticks += Number(r.ticks ?? 0) || 0
      agg.kills += Number(r.kills ?? 0) || 0
      agg.pu += Number(r.powerUpsCollected ?? 0) || 0
      const rowSpawn = puSpawnFromRow(r)
      if (rowSpawn != null) {
        agg.puSpawn += rowSpawn
        agg.puSpawnN++
      }
      agg.scoreSum += score
      agg.scoreSqSum += score * score
      // 承伤（dmgPerKill 分子）：全样本累计，不区分胜负；**分子分母同口径**——
      // 只有行内真有 playerDamageTaken 时才把该局计入（同时累计该局 kills），
      // 否则老课程 eval_log 缺字段会退化成假 0、或分子分母覆盖范围不一致而低估。
      const pd = Number(r.playerDamageTaken)
      if (Number.isFinite(pd)) {
        agg.dmg += pd
        agg.dmgKills += Number(r.kills ?? 0) || 0
        agg.dmgN++
      }
      // 歼灭率：manifest/eval 行的 enemyTotal，缺则 stage 反查。
      // ⚠ 云机实时体的 enemyTotal 只在 `metricValues` 里（白名单外）——顶层缺席时
      //   反查会拿关卡几何（classic 20 敌）冒充课程实跑敌数（o2 系列 2 敌）⇒ 歼灭率 ÷10。
      const stageId = Number(r.stage)
      const enemyTotal = resolveEnemyTotal(
        Number.isFinite(stageId) ? stageId : NaN,
        evalMetricValue(r, 'enemyTotal'),
        course,
      )
      if (enemyTotal != null && enemyTotal > 0) {
        agg.killRateKills += Number(r.kills ?? 0) || 0
        agg.killRateEnemies += enemyTotal
        agg.killRateN++
      }
      const sl = evalMetricValue(r, 'startLives')
      if (sl != null && sl > 0) {
        agg.startLivesSum += sl
        agg.startLivesN++
      }
      // 残血：仅胜局；(剩余命数 − 1) × 满血 + 当前命 hp（口径见 residualHpFromFields）
      const won = r.win === true || r.win === 1
      if (won) {
        // 胜局耗时：仅胜局累计 ticks（胜局缺 ticks/0 = 数据缺口，不计入分母）。
        const wt = Number(r.ticks ?? 0) || 0
        if (wt > 0) {
          agg.winTicks += wt
          agg.winN++
        }
        const fields = {
          outcome: 'stage_clear',
          playerDamageTaken:
            typeof r.playerDamageTaken === 'number' ? r.playerDamageTaken : undefined,
          playerDeaths: typeof r.playerDeaths === 'number' ? r.playerDeaths : undefined,
          puGotTank: typeof r.puGotTank === 'number' ? r.puGotTank : undefined,
          startLives: sl != null && sl > 0 ? sl : undefined,
          // 云机行同样只在快照里；缺它残血会退成「满血 − 整局承伤」的下限值。
          playerHpRatio: evalMetricValue(r, 'playerHpRatio') ?? undefined,
        }
        const rh = residualHpFromFields(fields, loadCourseStartLives(course))
        if (rh !== null) {
          agg.residualSum += rh
          agg.residualN++
        }
        const rp = residualHpPctFromFields(fields, loadCourseStartLives(course))
        if (rp !== null) {
          agg.residualPctSum += rp
          agg.residualPctN++
        }
      } else {
        // 败局耗时：仅败局累计 ticks（败局缺 ticks/0 = 数据缺口，不计入分母）。
        const lt = Number(r.ticks ?? 0) || 0
        if (lt > 0) {
          agg.lossTicks += lt
          agg.lossN++
        }
      }
      return
    }
    if (r.event !== 'eval_summary') return
    out.set(iter, {
      time: evalStampLocal(String((r.time ?? '') as string), r.nodes),
      games: Number(r.games ?? 0),
      wins: Number(r.wins ?? 0),
      winRate: typeof r.winRate === 'number' ? r.winRate : null,
      clears: Number(r.clears ?? 0),
      clearRate: typeof r.clearRate === 'number' ? r.clearRate : null,
      dropped: Number(r.dropped ?? 0),
      closeReason: typeof r.close_reason === 'string' ? r.close_reason : null,
      sec: Number(r.sec ?? 0),
      wver: String((r.wver ?? '') as string),
      outcomes: (r.outcomes ?? {}) as Record<string, number>,
      avgTicks: null,
      avgWinTicks: null,
      totalKills: null,
      totalPU: null,
      totalPUSpawn: null,
      avgResidualHp: null,
      avgLossTicks: null,
      dmgPerKill: null,
      scoreMean: null,
      scoreStd: null,
      // 环内拦截（2026-11-22，experiments §161）：summary 行直读，旧行 = null。
      ringIntrMean: typeof r.ring_intr_mean === 'number' ? r.ring_intr_mean : null,
      ringKillRate: typeof r.ring_kill_rate === 'number' ? r.ring_kill_rate : null,
      ringTtkMean: typeof r.ring_ttk_mean === 'number' ? r.ring_ttk_mean : null,
      innerPressFrac: typeof r.inner_press_frac === 'number' ? r.inner_press_frac : null,
      // option-low G3 闭环（2026-12-01）：只认显式数值；m1 旧账本 = null。
      lcbPp: typeof r.lcbPp === 'number' ? r.lcbPp : null,
      gateKind: typeof r.gateKind === 'string' ? r.gateKind : null,
      behaviorMetrics: null,
    })
  } catch {
    /* skip bad line */
  }
}

/** 逐局桶 → summary 派生字段。增量追加后重跑一遍：O(轮数 × 指标数)，远小于重扫账本。 */
function finalizeEvalSummaries(state: EvalSummaryState): Map<number, EvalSummary> {
  const { out, games, course } = state
  // 合并：每个 summary 只配它自己 wver 的逐局桶。总体 std（÷n）。
  for (const [iter, s] of out) {
    const agg = games.get(iter)?.get(s.wver)
    if (!agg || agg.n === 0) continue
    const mean = agg.scoreSum / agg.n
    s.avgTicks = Math.round(agg.ticks / agg.n)
    s.avgWinTicks = agg.winN > 0 ? Math.round(agg.winTicks / agg.winN) : null
    s.totalKills = agg.kills
    s.totalPU = agg.pu
    s.totalPUSpawn = agg.puSpawnN > 0 ? agg.puSpawn : null
    s.avgResidualHp = agg.residualN > 0 ? Math.round(agg.residualSum / agg.residualN) : null
    s.avgLossTicks = agg.lossN > 0 ? Math.round(agg.lossTicks / agg.lossN) : null
    // 承伤/杀：全样本口径（Σdmg / Σ同批 kills），保留 1 位小数（够看趋势）。
    // 无任何带 playerDamageTaken 的局（老课程）→ null（显示 -），不是 0。
    s.dmgPerKill = agg.dmgN > 0 && agg.dmgKills > 0 ? +(agg.dmg / agg.dmgKills).toFixed(1) : null
    s.killRate =
      agg.killRateN > 0 && agg.killRateEnemies > 0 ? agg.killRateKills / agg.killRateEnemies : null
    const evalStartLives =
      agg.startLivesN > 0 ? agg.startLivesSum / agg.startLivesN : loadCourseStartLives(course)
    s.dmgPerKillPct =
      s.dmgPerKill != null ? s.dmgPerKill / dmgPerKillCapacity(evalStartLives) : null
    s.avgResidualHpPct = agg.residualPctN > 0 ? agg.residualPctSum / agg.residualPctN : null
    s.scoreMean = +mean.toFixed(4)
    s.scoreStd = +Math.sqrt(Math.max(0, agg.scoreSqSum / agg.n - mean * mean)).toFixed(4)
    const behavior: Record<string, MetricStats> = {}
    for (const def of BEHAVIOR_METRICS) {
      const st = computeMetricStats(agg.metricValues.get(def.key) ?? [])
      if (st) behavior[def.key] = st
    }
    s.behaviorMetrics = Object.keys(behavior).length > 0 ? behavior : null
  }
  return out
}

/** 内容版 / 路径版共用的「一次性喂完」入口（冷存走这里；每次调用都是新状态）。 */
function collectEvalSummaries(
  course: string,
  feed: (onLine: (line: string) => void) => void,
): Map<number, EvalSummary> {
  const state = createEvalSummaryState(course)
  feed((line) => ingestEvalSummaryLine(state, line))
  return finalizeEvalSummaries(state)
}

/** 路径版 eval 汇总的**指纹 + 锚点 memo**（2026-11-23）。
 *
 *  为什么必须有：`/api/state` 每 3s 一拍、切课一次发两拍，而 `readIterMetrics` 每拍都调
 *  `readEvalSummaries`。实测 g9-def 的 `eval_log.jsonl` 408MB / 145k 行，一次全量解析
 *  3414–3799ms；g11-ringkill 117MB / 42k 行也要 1007–1285ms。这两门课恰是全仓最大两份，
 *  切过去就卡好几秒。账本是只追加的（`append_jsonl`）⇒ 指纹没变直接复用；新增字节只读
 *  尾部增量，靠 64B 锚点判「重写/截短」（与 `evalWinsMemo` 同一套纪律）。
 *
 *  ⚠ 不能只做「指纹变就全量重读」：在训课每几分钟追加一次 eval，那等于每次追加都卡 3.5s。 */
const evalSummariesMemo = new Map<
  string,
  {
    fp: string
    state: EvalSummaryState
    offset: number
    carry: string
    anchor: string
  }
>()

/** 路径版：tmp / 热备份目录（真实文件，`readChunkLines` 增量）。 */
export function readEvalSummaries(trajDir: string): Map<number, EvalSummary> {
  const course = courseFromTrajDir(trajDir)
  const logPath = join(trajDir, 'eval_log.jsonl')
  if (!existsSync(logPath)) return new Map()
  let size: number
  let fp: string
  try {
    const st = statSync(logPath)
    size = st.size
    fp = `${size}:${st.mtimeMs}`
  } catch {
    return new Map()
  }
  const hit = evalSummariesMemo.get(logPath)
  // 指纹没变也查一次锚点：同 size + 同 mtimeMs 的重写（测试夹具/备份回灌）不能吃旧账。
  if (hit && hit.fp === fp && readAnchor(logPath, hit.offset) === hit.anchor) return hit.state.out

  let state = hit ? hit.state : createEvalSummaryState(course)
  let start = 0
  let carry = ''
  if (hit) {
    if (size >= hit.offset && readAnchor(logPath, hit.offset) === hit.anchor) {
      start = hit.offset
      carry = hit.carry
    } else {
      state = createEvalSummaryState(course) // 重写 / 截短 / 换文件 ⇒ 全量重来
    }
  }
  let offset = start
  let nextCarry = ''
  try {
    const r = readChunkLines(
      logPath,
      start,
      carry,
      (line) => ingestEvalSummaryLine(state, line),
      start === 0,
    )
    offset = r.offset
    nextCarry = r.carry
  } catch {
    /* unreadable：游标保持不动，下次再试 */
  }
  finalizeEvalSummaries(state)
  evalSummariesMemo.set(logPath, {
    fp,
    state,
    offset,
    carry: nextCarry,
    anchor: readAnchor(logPath, offset),
  })
  return state.out
}

/** 内容版：冷存包（内存 buffer）⇒ 同一解析内核（plan §3.3 的「取内容 + 解析内容」拆分）。 */
export function parseEvalSummariesText(text: string, course: string): Map<number, EvalSummary> {
  return collectEvalSummaries(course, (onLine) => forEachTextLine(text, onLine))
}

/** 冷存分支专用：**一趟**文本扫描同时产 summary 与逐局胜负表。旧实现各调一次
 * `parseEvalSummariesText` / `parseEvalWinsText`，同一份解压文本被逐行 JSON.parse 两遍。 */
export function parseEvalSummariesAndWinsText(
  text: string,
  course: string,
): { summaries: Map<number, EvalSummary>; wins: Map<number, Map<string, boolean>> } {
  const state = createEvalSummaryState(course)
  const wins = new Map<number, Map<string, boolean>>()
  forEachTextLine(text, (line) => {
    ingestEvalSummaryLine(state, line)
    applyEvalWinLine(wins, line)
  })
  return { summaries: finalizeEvalSummaries(state), wins }
}

/** 逐局胜负表的解析内核（路径版与内容版共用 `applyEvalWinLine`）。 */
export function parseEvalWinsText(text: string): Map<number, Map<string, boolean>> {
  const byIter = new Map<number, Map<string, boolean>>()
  forEachTextLine(text, (line) => applyEvalWinLine(byIter, line))
  return byIter
}

// ---------------- 最新 in-loop eval 逐局视图（导出 replay 弹窗数据源） ----------------

/** 单局类型判定：win→胜利；outcome=max_ticks→超时；其余（gameover）→失败。
 *  BONUS 截断局（cleared 但 outcome=max_ticks）按 win=true 归「胜利」，cleared 徽标单独披露。 */
function evalGameClass(win: boolean, outcome: string): EvalGameClass {
  if (win) return 'win'
  return outcome === 'max_ticks' ? 'timeout' : 'fail'
}

/** 读取一轮 in-loop eval 的逐局行：`iter` 缺省 = eval_summary 的最大 iter（与指标表
 *  「eval」视图同口径，今天的行为逐字不变）；行 = 该 (iter, wver) 的全部 event=eval 行。
 *
 *  - `iter` 给了但该轮没有 summary（或该轮 summary 缺 wver）→ null（调用方 → available:false，
 *    **绝不回落到最新轮**：回落 = 拿别的轮的读数冒充）。
 *  - 排除带 `source` 字段的行（EvalBoard B/C 批与 A 层同册不同源，见 eval_done_keys）。
 *  - 同键重复落账取最后一条（断点重试诚实覆盖）。
 *  - 无任何 summary / 文件不可读 → null（弹窗显示「暂无 eval 评估记录」）。 */
/** 逐局视图的指纹 memo（2026-11-23）：弹窗打开 + 手动刷新都走这一条，旧实现
 *  `readEvalGames` 两趟全量扫 408MB 账本（实测 3895ms）。summary 头改用已缓存的
 *  `readEvalSummaries`，逐局行仍只扫一趟；结果按 (账本, iter) 指纹复用。 */
const evalGamesMemo = new Map<string, { fp: string; anchor: string; data: EvalGamesData | null }>()

export function readEvalGames(trajDir: string, iter?: number): EvalGamesData | null {
  const course = courseFromTrajDir(trajDir)
  const fallbackLives = course ? loadCourseStartLives(course) : ASSUMED_START_LIVES
  const logPath = join(trajDir, 'eval_log.jsonl')
  if (!existsSync(logPath)) return null
  let size: number
  let fp: string
  try {
    const st = statSync(logPath)
    size = st.size
    fp = `${size}:${st.mtimeMs}`
  } catch {
    return null
  }
  const memoKey = `${logPath}|${iter ?? ''}`
  const hit = evalGamesMemo.get(memoKey)
  if (hit && hit.fp === fp && readAnchor(logPath, size) === hit.anchor) return hit.data

  // 第一趟原样只为了 summary 的 (iter, wver, time)——直接复用 /api/state 已经缓存的
  // evalSummaries（同一份账本、同一条 evalStampLocal 口径），不再为它重扫一遍全文。
  const summaries = readEvalSummaries(trajDir)
  if (summaries.size === 0) return null
  let target: number
  if (iter === undefined) {
    let latest = -1
    for (const it of summaries.keys()) if (it > latest) latest = it
    target = latest
  } else if (summaries.has(iter)) {
    target = iter
  } else {
    return null // 该轮没有 summary —— 不回落（回落 = 拿别的轮的读数冒充）
  }
  const head = summaries.get(target)
  if (!head || !head.wver) return null

  // 第二趟：收集该 (iter, wver) 的逐局行（同键覆盖；B/C source 行排除）。
  const rows = new Map<string, EvalGameRow>()
  const outcomes: Record<string, number> = {}
  try {
    readChunkLines(
      logPath,
      0,
      '',
      (line) => {
        if (!line.trim()) return
        try {
          const r = JSON.parse(line) as Record<string, unknown>
          if (r.event !== 'eval' || 'source' in r) return
          if (Number(r.iter ?? -1) !== target || String((r.wver ?? '') as string) !== head.wver)
            return
          const stage = Number(r.stage)
          const seed = Number(r.seed)
          if (!Number.isInteger(stage) || !Number.isInteger(seed)) return
          const outcome = String((r.outcome ?? '') as string)
          const win = r.win === true || r.win === 1
          const cleared = r.cleared === true || r.cleared === 1
          const kills = Number(r.kills ?? 0) || 0
          const dmgTaken =
            typeof r.playerDamageTaken === 'number' && Number.isFinite(r.playerDamageTaken)
              ? r.playerDamageTaken
              : null
          // 残血：与 readEvalSummaries 聚合同口径——胜局按 stage_clear 推算
          // （BONUS 截断胜局 outcome=max_ticks，容量公式同样成立），败局恒 null。
          const residualHp = win
            ? residualHpFromFields(
                {
                  outcome: 'stage_clear',
                  playerDamageTaken: dmgTaken ?? undefined,
                  playerDeaths: typeof r.playerDeaths === 'number' ? r.playerDeaths : undefined,
                  puGotTank: typeof r.puGotTank === 'number' ? r.puGotTank : undefined,
                  // 云机能带行的 playerHpRatio 只在 `metricValues` 里（快照优先，同 `readEvalSummaries`）；
                  // 直读顶层会退成「满血 − 整局承伤」的下限值。
                  playerHpRatio: evalMetricValue(r, 'playerHpRatio') ?? undefined,
                },
                fallbackLives,
              )
            : null
          rows.set(`${stage}:${seed}`, {
            stage,
            seed,
            stageName: '', // api.buildEvalGamesView 按 stage id 解析（本层不 import src/config）
            cls: evalGameClass(win, outcome),
            cleared,
            outcome,
            ticks: Number(r.ticks ?? 0) || 0,
            kills,
            dmgTaken,
            dmgPerKill: dmgTaken != null && kills > 0 ? +(dmgTaken / kills).toFixed(1) : null,
            residualHp,
            pu: Number(r.powerUpsCollected ?? 0) || 0,
            score: typeof r.score === 'number' ? r.score : null,
            node: String((r.node ?? '') as string),
            // 逐局行自带 node：云机的行（`node === 'cloud'`）time 也是 UTC 钟 → 逐行判，
            // 不借 summary 的 nodes（混合节点轮里两种行并存）。
            time:
              r.node === 'cloud'
                ? utcStampToLocal(String((r.time ?? '') as string))
                : String((r.time ?? '') as string),
          })
          outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
        } catch {
          /* skip bad line */
        }
      },
      true,
    )
  } catch {
    /* unreadable → 有 summary 无行也照常返回（rows 空，弹窗只显示概要） */
  }
  const all = [...rows.values()].sort((a, b) => a.stage - b.stage || a.seed - b.seed)
  let wins = 0
  let clears = 0
  for (const row of all) {
    if (row.cls === 'win') wins++
    if (row.cleared) clears++
  }
  const data: EvalGamesData = {
    iter: target,
    wver: head.wver,
    time: head.time,
    games: all.length,
    wins,
    winRate: all.length > 0 ? wins / all.length : null,
    clears,
    outcomes,
    rows: all,
  }
  evalGamesMemo.set(memoKey, { fp, anchor: readAnchor(logPath, size), data })
  return data
}

/** 该课程的全部可导出 eval 轮（导出 replay 弹窗的选择器数据源）。
 *
 *  **summary-only 单趟扫描**：逐局行占体积 99%（单轮可达 200 行 × 上百轮），本函数一列都不读
 *  ——成本纪律的先例见 eval-board/ckpts.ts（只 stat 不读内容）与 stack/kickstart-receipt.ts
 *  （不调 readEvalSummaries）。按 iter 降序返回。
 *
 *  谓词与 `readEvalSummaries` 的 summary 行**同源**：`Number.isInteger(iter) && iter >= 0 && wver 非空`
 *  ——否则会漏出「列表里有、点开零行」的形状（缺 wver 的轮在视图里配不上，无法导出）。
 *  `reused_wver === true`（eval_a_once 的「同 wver 已在别轮评完」回填）单独标出：
 *  这类 summary 的逐局行归属原 iter，本轮的逐局行**不存在**，选开是一张空表。
 *  无 eval_log → 空数组（不是 null：弹窗按空列表显示「暂无评估记录」）。 */
function applyEvalRoundLine(byIter: Map<number, EvalRoundOption>, line: string): void {
  if (!line.trim()) return
  try {
    const r = JSON.parse(line) as Record<string, unknown>
    if (r.event !== 'eval_summary') return
    const iter = Number(r.iter ?? -1)
    const wver = String((r.wver ?? '') as string)
    if (!Number.isInteger(iter) || iter < 0 || !wver) return
    const games = typeof r.games === 'number' && Number.isFinite(r.games) ? r.games : null
    const wins = typeof r.wins === 'number' && Number.isFinite(r.wins) ? r.wins : null
    const rawWr = typeof r.winRate === 'number' && Number.isFinite(r.winRate) ? r.winRate : null
    byIter.set(iter, {
      iter,
      wver,
      time: String((r.time ?? '') as string),
      games,
      wins,
      winRate: rawWr ?? (games != null && games > 0 && wins != null ? wins / games : null),
      reusedWver: r.reused_wver === true,
    })
  } catch {
    /* skip bad line */
  }
}

/** 轮列表的指纹 + 锚点 memo（2026-11-23）：弹窗每开一次原本都要把 g9-def 的 408MB
 *  账本整趟扫一遍（实测 2019ms），只为读几百行 summary。保持「单趟 summary-only」
 *  语义不变，只是把结果按账本指纹留下来，追加走尾部增量。 */
const evalRoundOptionsMemo = new Map<
  string,
  {
    fp: string
    byIter: Map<number, EvalRoundOption>
    out: EvalRoundOption[]
    offset: number
    carry: string
    anchor: string
  }
>()

export function readEvalRoundOptions(trajDir: string): EvalRoundOption[] {
  const logPath = join(trajDir, 'eval_log.jsonl')
  if (!existsSync(logPath)) return []
  let size: number
  let fp: string
  try {
    const st = statSync(logPath)
    size = st.size
    fp = `${size}:${st.mtimeMs}`
  } catch {
    return []
  }
  const hit = evalRoundOptionsMemo.get(logPath)
  if (hit && hit.fp === fp && readAnchor(logPath, size) === hit.anchor) return hit.out

  let byIter = hit ? hit.byIter : new Map<number, EvalRoundOption>()
  let start = 0
  let carry = ''
  if (hit) {
    if (size >= hit.offset && readAnchor(logPath, hit.offset) === hit.anchor) {
      start = hit.offset
      carry = hit.carry
    } else {
      byIter = new Map()
    }
  }
  let offset
  let nextCarry
  try {
    const r = readChunkLines(
      logPath,
      start,
      carry,
      (line) => applyEvalRoundLine(byIter, line),
      start === 0,
    )
    offset = r.offset
    nextCarry = r.carry
  } catch {
    return hit ? hit.out : []
  }
  const out = [...byIter.values()].sort((a, b) => b.iter - a.iter)
  evalRoundOptionsMemo.set(logPath, {
    fp,
    byIter,
    out,
    offset,
    carry: nextCarry,
    anchor: readAnchor(logPath, offset),
  })
  return out
}

/** eval 逐局胜负表：iter → `stage:seed` → win（同键重复落账取最后一条）。
 * 配对裁判与逐轮装配共用这一次扫描。 */
/** `eval_log.jsonl` 逐局胜负表的**指纹 memo**（2026-10-17）。
 *
 *  为什么必须有（实测）：一次 `/api/state` 构建里 `readIterMetrics` 与 `readPairedReferee`
 *  **各调一次**本函数 ⇒ 同一份账本被 `readFileSync` + `split('\n')` 读**两遍**。而账本已经长到
 *  16MB（三门课合计 42MB：`tmp/y20-{far,wall,escape}/eval_log.jsonl`）⇒ 每次 5s 快照刷新
 *  产生 +240MB 的堆/外部内存尖峰（`/api/mem` 实测 heapUsed 421→673、external 395→632），
 *  控制台 RSS 因此在 645MB↔1.7GB 之间跳（priv 不还页）。
 *
 *  指纹 = `size:mtimeMs`（追加即失效 ⇒ 语义不变，只是不再"同一趟读两遍"）。 */
const evalWinsMemo = new Map<
  string,
  {
    fp: string
    byIter: Map<number, Map<string, boolean>>
    offset: number
    carry: string
    anchor: string
  }
>()

/** 增量解析把一个文件里的 eval 行并进 `byIter`；返回新的已读游标位与残片。
 *
 *  ★ 2026-10-17：账本是**只追加**的（`append_jsonl`），而每次追加都会让指纹变 ⇒ 旧实现
 *  「指纹变 ⇒ 全量重读 16MB」在训练中等于**每 5s 读一遍 16MB**（三门课 42MB、逐局一行）。
 *  增量后只读新增那几行。正确性靠**锚点校验**（`readAnchor`）：追加不动历史字节 ⇒ 命中；
 *  被重写/截短 ⇒ 失配 ⇒ 调用方归零重读（与 `pool-history.readOfflineLegs` 同一套纪律，
 *  那一刀的教训：只靠 `size < offset` 判不出"重写后更大"的文件）。 */
/** 一行 eval 行 → 并进 `byIter`。抽成函数是因为**全量读的末尾残片**也要走同一套解析
 *  （见 `mergeEvalWins` 末尾那三行注释）—— 两份写法会漂。 */
function applyEvalWinLine(byIter: Map<number, Map<string, boolean>>, line: string): void {
  if (!line.trim()) return
  try {
    const r = JSON.parse(line) as Record<string, unknown>
    if (r.event !== 'eval') return
    const iter = Number(r.iter ?? -1)
    const stage = Number(r.stage)
    const seed = Number(r.seed)
    if (
      !Number.isInteger(iter) ||
      iter < 0 ||
      !Number.isInteger(stage) ||
      !Number.isInteger(seed)
    ) {
      return
    }
    let m = byIter.get(iter)
    if (!m) {
      m = new Map()
      byIter.set(iter, m)
    }
    m.set(`${stage}:${seed}`, r.win === true || r.win === 1)
  } catch {
    /* skip bad line */
  }
}

function mergeEvalWins(
  logPath: string,
  byIter: Map<number, Map<string, boolean>>,
  start: number,
  carry: string,
): { offset: number; carry: string } {
  try {
    // ★ 分块逐行（`readChunkLines`）：旧实现 `readFileSync(...).split('\n')` 把 16MB 文本裂成
    // 几十万个字符串（峰值 = 文本 + 行数组 + 每行 JSON 对象）。分块后峰值 = 1MiB 块 + 残片；
    // 且**从 `start` 起读**（账本只追加 ⇒ 通常只剩几行）。
    // `tailAsLine`：全量读时末尾无换行的最后一行也要交付（旧 `split` 语义）；增量读不交付
    // （那可能是写者没写完的半行）。
    const r = readChunkLines(
      logPath,
      start,
      carry,
      (line) => applyEvalWinLine(byIter, line),
      start === 0,
    )
    return { offset: r.offset, carry: r.carry }
  } catch {
    /* unreadable：游标保持不动，下次再试 */
    return { offset: start, carry }
  }
}

export function readEvalGameWins(trajDir: string): Map<number, Map<string, boolean>> {
  const logPath = join(trajDir, 'eval_log.jsonl')
  let size: number
  let fp: string
  try {
    const st = statSync(logPath)
    size = st.size
    fp = `${st.size}:${st.mtimeMs}`
  } catch {
    return new Map() // 文件不存在/不可读：空表（与旧实现同）
  }
  const hit = evalWinsMemo.get(logPath)
  if (hit && hit.fp === fp) return hit.byIter
  // 增量：能续读就续读（锚点校验），否则归零重读
  let byIter = hit ? hit.byIter : new Map<number, Map<string, boolean>>()
  let start = 0
  let carry = ''
  if (hit) {
    if (size >= hit.offset && readAnchor(logPath, hit.offset) === hit.anchor) {
      start = hit.offset
      carry = hit.carry
    } else {
      byIter = new Map() // 被重写/截短/换文件 ⇒ 全量重来（旧数据不可信）
    }
  }
  const next = mergeEvalWins(logPath, byIter, start, carry)
  evalWinsMemo.set(logPath, {
    fp,
    byIter,
    offset: next.offset,
    carry: next.carry,
    anchor: readAnchor(logPath, next.offset),
  })
  return byIter
}

/** 两轮胜负表配对比较（baseIter → ckptIter）：b01/b10 只看不一致对。 */
export function compareSeedMaps(
  ma: Map<string, boolean>,
  mb: Map<string, boolean>,
  baseIter: number,
  ckptIter: number,
): PairedCompare {
  let b01 = 0
  let b10 = 0
  let paired = 0
  for (const [k, wa] of ma) {
    const wb = mb.get(k)
    if (wb === undefined) continue
    paired++
    if (!wa && wb) b01++
    else if (wa && !wb) b10++
  }
  const union = new Set([...ma.keys(), ...mb.keys()])
  return {
    baseIter,
    ckptIter,
    paired,
    unpaired: union.size - paired,
    b01,
    b10,
    deltaPp: paired > 0 ? +((100 * (b01 - b10)) / paired).toFixed(1) : 0,
    p: mcnemarP(b01, b10),
    verdict: pairedVerdict({ b01, b10, b11: 0, b00: 0 }),
  }
}

/** 配对裁判（只读哨兵，不进门判）：最新 eval vs it0 基线（bc 权重）/ vs 上一 eval 轮。
 *
 * 同 (stage,seed) 逐局配对，比较的是同一语料下两个 checkpoint 的贪心胜负——
 * 跨语料（不同轮用了不同 seed 集）时差分把卷面难度抵消掉。一边缺席的
 * 局只计 unpaired 诚实披露。单轮/无数据 → 对应项 null（UI 空态）。
 *
 * 2026-10-22（DECISIONS §2026-10-22-fixed-offpool-eval-seeds）：A 层语料改成**固定池外池**
 * （每轮同一批 (stage,seed)）⇒ 这一列从「半数 unpaired」变成**逐局全配对**，它读到的
 * 差异才是策略差异而不是卷面差异。 */
/** 从「逐局胜负表」组装配对裁判（路径版与内容版共用）。 */
export function buildPairedReferee(
  byIter: Map<number, Map<string, boolean>>,
): PairedReferee | null {
  const iters = [...byIter.keys()].sort((a, b) => a - b)
  if (iters.length === 0) return null
  const latest = iters[iters.length - 1]
  // 开腿基准同上：优先 it0（bc 权重基线），无则退回首个 eval 轮。
  const first = iters.includes(0) ? 0 : iters[0]
  const get = (it: number): Map<string, boolean> => byIter.get(it) ?? new Map<string, boolean>()
  const vsFirst = first === latest ? null : compareSeedMaps(get(first), get(latest), first, latest)
  const vsPrev =
    iters.length < 2
      ? null
      : compareSeedMaps(get(iters[iters.length - 2]), get(latest), iters[iters.length - 2], latest)
  if (!vsFirst && !vsPrev) return null
  return { vsFirst, vsPrev }
}

export function readPairedReferee(trajDir: string): PairedReferee | null {
  return buildPairedReferee(readEvalGameWins(trajDir))
}

/** evalData 挂载逐轮配对（无 evalData 原样返回 null；浅拷贝不污染共享表）。 */
function withPaired(
  s: EvalSummary | undefined,
  pairedVsFirst: PairedCompare | null,
): EvalSummary | null {
  if (!s) return null
  return { ...s, pairedVsFirst }
}

/** 指标行的输入（**内容源**，不绑路径）：live/mirror 从目录取，冷存从包内 buffer 取。
 *  `roundActuals` 是唯一的逐轮 FS 读者（`it<N>/per-game.json` / manifest），冷存传 `() => null`
 *  （actuals 只能来自 `.pool-actuals-cache.json`——评审 F15/§0 诚实账）。 */
export interface IterMetricsInput {
  trainingLogText: string
  evalSummaries: Map<number, EvalSummary>
  evalWins: Map<number, Map<string, boolean>>
  actualsCache: Map<number, CachedActuals>
  roundActuals: (iter: number) => IterActuals | null
}

/** 从 training_log **内容**构建最近 500 轮指标（原 `readIterMetrics` 的解析半身）。 */
export function buildIterRows(input: IterMetricsInput): { rows: IterRow[]; cacheDirty: boolean } {
  // §361②：完整指标表要显示所有 iter，不再截断到 20。500 上限只防病态日志
  // （单行重复写/双 trainer 事故的千轮级日志）撑爆 /api/state payload。
  const MAX = 500
  // eval 汇总与逐局胜负表：由调用方从同一内容源产出（路径版走 readChunkLines，冷存走 text）。
  const { evalSummaries, evalWins, actualsCache, roundActuals } = input
  const evalIters = [...evalWins.keys()].sort((a, b) => a - b)
  // 配对基线 = it0（课程 bc 权重的干净评估，trainer 在本 run 首次 rollout 收官后补派）
  // ——恒定、跨腿可比。无 it0 时退回首个 eval 轮（兼容 it0 上线前已跑完的腿）：
  // "首条 eval" 会随 run 起点漂移（resume 时首条可能是 it50，配对比的是中途两点）。
  const evalBaseline = evalIters.length === 0 ? null : evalIters.includes(0) ? 0 : evalIters[0]
  const pairedByIter = new Map<number, PairedCompare | null>()
  if (evalBaseline !== null) {
    for (const it of evalIters) {
      if (it === evalBaseline) {
        pairedByIter.set(it, null) // 基线本轮：vs自己不判，UI 显示“基线”
        continue
      }
      const c = compareSeedMaps(
        evalWins.get(evalBaseline) ?? new Map<string, boolean>(),
        evalWins.get(it) ?? new Map<string, boolean>(),
        evalBaseline,
        it,
      )
      pairedByIter.set(it, c.paired > 0 ? c : null)
    }
  }
  let cacheDirty = false
  try {
    if (!input.trainingLogText) return { rows: [], cacheDirty: false }
    const rows: IterRow[] = []
    forEachTextLine(input.trainingLogText, (line) => {
      if (!line.trim()) return
      try {
        const r = JSON.parse(line) as Record<string, unknown>
        // 两种行都能出指标行：
        //   · `iteration`    = 本轮**结算完**（含 PPO 与传输账）；
        //   · `rollout_end`  = 本轮**采集收官即刻**（PPO 还没跑 / 权重还没回传）。
        // 后者是用户 2026-10-19 的口径修复：**指标表**要「采集一结束就多一点」，不是
        // 「等 W(it+1) 回来才多一点」。同 iter 取文件里最后一条（见下方去重）
        // ⇒ PPO 落账后 `rollout_end` 行自动被覆盖，不留残影。
        // （走势图自 2026-11-04 起只画**已结算**轮：未结算的点不进序列，见 `view/series.ts`。）
        if (r.event !== 'iteration' && r.event !== 'rollout_end') return
        const early = r.event === 'rollout_end'
        /** PPO 侧字段（`rollout_end` 时还没跑 ⇒ NaN 缺口，绝不写 0 冒充）；
         *  旧行口径 = `Number(v ?? 0)`。 */
        const ppo = (v: unknown): number => (early ? Number.NaN : Number(v ?? 0))
        /** 同上，但旧行口径是「缺键 = null」的那两列。 */
        const ppoOrNull = (v: unknown): number | null =>
          early ? Number.NaN : v != null ? Number(v) : null
        const dm = (r.dim_means ?? {}) as Record<string, number>
        const topDims = Object.entries(dm)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([k, v]) => `${k}:${(v * 100).toFixed(0)}%`)
          .join(' ')
        const iter = Number(r.iter ?? 0)
        const rowTime = String((r.time ?? '') as string)
        let actuals: IterActuals | null = null
        const cached = actualsCache.get(iter)
        if (cached && cached.time === rowTime) {
          // 缓存命中必须**整对象透传**：百分比字段（killRate/dmgPerKillPct/avgResidualHpPct）
          // 漏拷会让表列恒空（schema 门闩已在 loadActualsCache 挡掉旧缓存）。
          actuals = {
            games: cached.games,
            totalKills: cached.totalKills,
            totalPU: cached.totalPU,
            totalPUSpawn: cached.totalPUSpawn ?? null,
            avgTicks: cached.avgTicks,
            avgResidualHp: cached.avgResidualHp ?? null,
            avgWinTicks: cached.avgWinTicks ?? null,
            avgLossTicks: cached.avgLossTicks ?? null,
            dmgPerKill: cached.dmgPerKill ?? null,
            killRate: cached.killRate ?? null,
            dmgPerKillPct: cached.dmgPerKillPct ?? null,
            avgResidualHpPct: cached.avgResidualHpPct ?? null,
            behaviorMetrics: cached.behaviorMetrics ?? null,
          }
        } else {
          actuals = roundActuals(iter)
          if (actuals) {
            actualsCache.set(iter, { ...actuals, time: rowTime, schemaV: ACTUALS_SCHEMA_V })
            cacheDirty = true
          }
        }
        rows.push({
          iter,
          time: rowTime,
          wire: early ? null : parseIterWire(r.wire),
          winRate: Number(r.winRate ?? 0),
          scoreMean: Number(r.score_mean ?? 0),
          scoreStd: Number(r.score_std ?? 0),
          samples: Number(r.samples ?? 0),
          rolloutSec: Number(r.rollout_sec ?? 0),
          ppoSec: ppo(r.ppo_sec),
          pureCollectSec: r.pure_collect_sec != null ? Number(r.pure_collect_sec) : null,
          ppoCloudSec: ppoOrNull(r.ppo_cloud_sec),
          // 权重下发是**采集侧**的墙钟（report 里本来就有）⇒ rollout_end 也带它。
          distPhaseSec: r.dist_phase_sec != null ? Number(r.dist_phase_sec) : null,
          kl: ppo(r.kl),
          entropy: ppo(r.entropy),
          policyLoss: ppo(r.policy),
          valueLoss: ppo(r.value),
          meanRet: ppo(r.mean_ret),
          lr: ppo(r.lr),
          expectedGames: Number(r.expectedGames ?? 0),
          // 「采集已收官、PPO 未回传」的行：UI 在 iter 列标一盏灯，读数不冒充。
          pendingPpo: early,
          // 该轮干净评估还在跑：eval_log 已有逐局行、但没有结算过的 summary。
          // 两表都在手边（同一内容源）⇒ 不用再扫一遍盘；走势图据此跳过这一轮。
          evalInFlight: evalWins.has(iter) && !evalSummaries.has(iter),
          halted: Boolean(r.halted),
          topDims,
          avgTicks:
            Number(r.expectedGames) > 0
              ? Math.round(Number(r.ticks ?? 0) / Number(r.expectedGames))
              : 0,
          accuracy: Number(dm.accuracy ?? 0),
          loot: Number(dm.loot ?? 0),
          kills: +(Number(dm.progress ?? 0) * 20).toFixed(2),
          actuals,
          // 采样子集（窗口）+ 分关采集账 + 触顶标记：与 rollout 读数同为采集侧事实
          // （`rollout_end` 行也带）⇒ 采集一收官就上屏，不等 PPO 回传。
          rotation: parseIterRotation(r.rotation),
          volume: parseIterVolume(r.volume_stage_stats),
          capped: r.transitions_capped === true ? true : null,
          evalData: withPaired(evalSummaries.get(iter), pairedByIter.get(iter) ?? null),
        })
      } catch {
        /* skip bad line */
      }
    })
    // 同 iter 去重：正常时序下 rollout_end 在前、iteration 在后 ⇒ 取最后一条（= 最新对账
    // 结果，双 trainer 并行事故的口径）；但**信息量优先于时序** —— `iteration` 行带着
    // rollout_end 的全部字段再加 PPO/传输账，乱序/重放时它必须胜出（否则结算完的轮会
    // 退化成「PPO 中」的空缺口行）。
    const byIter = new Map<number, IterRow>()
    for (const r of rows) {
      const prev = byIter.get(r.iter)
      if (!prev || (prev.pendingPpo && !r.pendingPpo)) byIter.set(r.iter, r)
    }
    const merged = [...byIter.values()]
    merged.sort((a, b) => b.iter - a.iter)
    // it0 基线行（bc 权重评估）：它没有 rollout 采样、只有干净评估 ⇒ 合成一行；
    // rollout 派生字段一律 NaN（趋势图的缺口约定——写成 0 会在图上多画一个假零点）。
    // 表格只在 eval 子行渲染它（MetricsTable.buildRows 跳过 iter<=0 的主行）。
    // 必须先有 ≥1 条真实 iteration 行才合成：否则 latestRow 会把基线当成"最新轮"。
    const base0 = evalSummaries.get(0)
    if (base0 && merged.some((r) => r.iter > 0) && !merged.some((r) => r.iter === 0)) {
      merged.push({
        iter: 0,
        time: base0.time,
        winRate: Number.NaN,
        scoreMean: Number.NaN,
        scoreStd: Number.NaN,
        samples: 0,
        rolloutSec: 0,
        ppoSec: 0,
        pureCollectSec: null,
        ppoCloudSec: null,
        distPhaseSec: null,
        kl: Number.NaN,
        entropy: Number.NaN,
        policyLoss: Number.NaN,
        valueLoss: Number.NaN,
        meanRet: Number.NaN,
        lr: 0,
        expectedGames: 0,
        halted: false,
        topDims: '',
        avgTicks: 0,
        accuracy: Number.NaN,
        loot: Number.NaN,
        kills: Number.NaN,
        actuals: null,
        // 基线自己：vs 自己不判（pairedVsFirst = null → UI 标"基线"）
        evalData: withPaired(base0, null),
      })
      merged.sort((a, b) => b.iter - a.iter)
    }
    return { rows: merged.slice(0, MAX), cacheDirty }
  } catch {
    return { rows: [], cacheDirty: false }
  }
}

/** 路径版：读取最近 500 轮指标（实际值缓存优先；`writeCache:false` = mirror/archive 只读）。 */
export function readIterMetrics(
  trajDir: string,
  opts: { writeCache?: boolean } = {},
): { rows: IterRow[] } {
  const logPath = join(trajDir, 'training_log.jsonl')
  let trainingLogText: string
  try {
    trainingLogText = readFileSync(logPath, 'utf8')
  } catch {
    return { rows: [] }
  }
  const actualsCache = loadActualsCache(trajDir)
  const result = buildIterRows({
    trainingLogText,
    evalSummaries: readEvalSummaries(trajDir),
    evalWins: readEvalGameWins(trajDir),
    actualsCache,
    roundActuals: (iter) => readRoundActuals(trajDir, iter),
  })
  if (result.cacheDirty && opts.writeCache !== false) saveActualsCache(trajDir, actualsCache)
  return { rows: result.rows }
}

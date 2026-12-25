#!/usr/bin/env bun
/**
 * rule-pool-debug.ts — Rule AI 满池翻转局调试工作流工具。
 *
 * 用途（2026-12-21 用户口径）：
 *   1. `flips`：对比两份 2100 局 JSONL，按分歧严重度列出负翻转（ref 胜、cur 负）；
 *   2. `trace`：单局 Rule AI 逐 tick 行为 trace（目标/策略/输入/敌人/道具/事件）；
 *   3. `rerun`：只重跑上次满池的翻转局（缓存 + codeHash 失效），算翻转局净胜；
 *      净胜后再用 `eval-course-ckpt --reuse-jsonl <cache>` 跑满池，跳过已跑翻转局。
 *
 * Usage:
 *   bun tools/sim/rule-pool-debug.ts flips --ref tmp/rule-hard-g14.jsonl \
 *     --cur tmp/rule-hard-g24t.jsonl [--limit 30] [--negative-only] [--json]
 *   bun tools/sim/rule-pool-debug.ts trace --id 161 [--out tmp/trace-161.jsonl] \
 *     [--from 0 --to 99999 --every 1 --changes] [--json]
 *   bun tools/sim/rule-pool-debug.ts trace --stage 21 --seed 43895724 [--course ...]
 *   bun tools/sim/rule-pool-debug.ts rerun --ref tmp/rule-hard-g14.jsonl \
 *     --cur tmp/rule-hard-g24t.jsonl --cache tmp/rule-flips-g24.jsonl [--jobs 8]
 *
 * 默认口径：course=nn-training/levels/classic35.jsonc, games=2100, seed0=43895720。
 * game id → (stageLocal, seed)：stageLocal = id % stages.length；seed = seed0 + floor(id / stages.length)。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { computeCodeHash } from '../../sampler/codehash-files'
import { aotBinaryFresh } from '../lib/aot-default'
import { bunInterpreter } from '../lib/bun-runtime'
import { decodeStageGrid } from '../../src/nn/config-stage'
import { runRuleTraceOne, type RuleTraceSample } from './export-eval-game'

// 独立可执行（AOT）里 `import.meta.dir` 指向虚拟文件系统 `/$bunfs/root`，
// 读不到仓库真实的 nn-training/tmp；此时 `aot-run.ts` 以仓根为 cwd 启动，
// 直接用 `process.cwd()` 才能解析相对路径。
const REPO_ROOT = Bun.isStandaloneExecutable ? process.cwd() : resolve(import.meta.dir, '..', '..')
const DEFAULT_COURSE = 'nn-training/levels/classic35.jsonc'
const DEFAULT_GAMES = 2100
const DEFAULT_SEED0 = 43895720
const DEFAULT_JOBS = 8

/**
 * 翻转局重跑固定走 AOT（Bun 1.5 `bun compile`，见 `tools/aot-run.ts`）：
 * 本工具自身可能被 `aot-run` 包成独立可执行（此时 `process.execPath` 不是 bun），
 * 所以只有「缓存产物与当前源码指纹一致」时才直接 spawn 二进制；否则经 `aot-run.ts`
 * 现编现跑，由它按源码指纹保证二进制与当前 src/tools 一致。
 */
function spawnEvalCourse(args: string[]) {
  const bin = join(
    REPO_ROOT,
    'tmp',
    'aot',
    `eval-course-ckpt${process.platform === 'win32' ? '.exe' : ''}`,
  )
  if (Bun.isStandaloneExecutable && aotBinaryFresh(REPO_ROOT, 'eval-course-ckpt')) {
    return spawnSync(bin, args, { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true })
  }
  return spawnSync(
    bunInterpreter(),
    ['tools/aot-run.ts', 'tools/sim/eval-course-ckpt.ts', ...args],
    {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    },
  )
}

const USAGE = `Rule AI 满池翻转局调试工具

用法:
  bun tools/sim/rule-pool-debug.ts flips --ref <baseline.jsonl> --cur <last-full.jsonl>
      [--limit N] [--negative-only] [--json]
  bun tools/sim/rule-pool-debug.ts trace --id <gameId> | --stage <0-based> --seed <seed>
      [--course ${DEFAULT_COURSE}] [--seed0 ${DEFAULT_SEED0}] [--games ${DEFAULT_GAMES}]
      [--stage-id <2000+local>] [--from N] [--to N] [--every N] [--changes]
      [--out <trace.jsonl>] [--json]
  bun tools/sim/rule-pool-debug.ts rerun --ref <baseline.jsonl> --cur <last-full.jsonl>
      [--cache tmp/rule-flips.jsonl] [--course ${DEFAULT_COURSE}]
      [--games ${DEFAULT_GAMES}] [--seed0 ${DEFAULT_SEED0}] [--jobs ${DEFAULT_JOBS}]
      [--ids 161,162 | --ids-file <file>] [--negative-only] [--limit N]

流程:
  1) flips 找负翻转最多/分歧最大的局 → 2) trace 逐 tick 定位 → 修到该局胜；
  3) rerun 只重跑翻转局缓存：净胜 → 用 --reuse-jsonl 跑满池（跳过已跑翻转局）；
     净负 → 继续挑下一个严重负翻转局 trace/修复。`

const argv = process.argv.slice(2)
const mode = argv[0]

function opt(name: string): string | undefined {
  const pre = `--${name}=`
  for (const a of argv) {
    if (a.startsWith(pre)) return a.slice(pre.length)
  }
  const i = argv.indexOf(`--${name}`)
  if (i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) return argv[i + 1]
  return undefined
}

function flag(name: string): boolean {
  return argv.includes(`--${name}`) || argv.some((a) => a.startsWith(`--${name}=`))
}

function fail(msg: string, code = 2): never {
  console.error(`[rule-pool-debug] ${msg}`)
  process.exit(code)
}

function intOpt(name: string, fallback: number): number {
  const raw = opt(name)
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n)) fail(`--${name} 必须是非负整数: ${raw}`)
  return n
}

function repoPath(p: string): string {
  return resolve(REPO_ROOT, p)
}

function stripJsonc(text: string): string {
  let out = ''
  let inStr = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    const n = text[i + 1]
    if (inStr) {
      out += c
      if (c === '\\') {
        out += text[i + 1] ?? ''
        i++
      } else if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      inStr = true
      out += c
    } else if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && n === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
    } else {
      out += c
    }
  }
  return out
}

function stripTrailingCommas(text: string): string {
  let out = ''
  let inStr = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (inStr) {
      out += c
      if (c === '\\') {
        out += text[i + 1] ?? ''
        i++
      } else if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      inStr = true
      out += c
    } else if (c === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j] ?? '')) j++
      if (text[j] !== ']' && text[j] !== '}') out += c
    } else {
      out += c
    }
  }
  return out
}

interface CourseDoc {
  difficulty?: string
  max_ticks?: number
  player?: { lives?: number; level?: number }
  level?: string
  stages?: Array<Record<string, unknown> & { name?: string }>
}

interface CourseInfo {
  /** 用户传入的路径（用于打印命令）。 */
  arg: string
  path: string
  stages: Array<Record<string, unknown> & { name?: string }>
  env: { difficulty: string; maxTicks: number; lives: number; level: number }
}

function loadCourse(courseArg: string): CourseInfo {
  const path = repoPath(courseArg)
  if (!existsSync(path)) fail(`课程不存在: ${courseArg}`)
  const doc = JSON.parse(stripTrailingCommas(stripJsonc(readFileSync(path, 'utf8')))) as CourseDoc
  let stages = doc.stages
  let levelDoc: CourseDoc | null = null
  if ((!Array.isArray(stages) || stages.length === 0) && typeof doc.level === 'string') {
    const lv =
      doc.level.endsWith('.jsonc') || doc.level.endsWith('.json')
        ? doc.level
        : `nn-training/levels/${doc.level}.jsonc`
    const lvPath = repoPath(lv)
    if (!existsSync(lvPath)) fail(`课程引用的关卡文件不存在: ${lv}`)
    levelDoc = JSON.parse(
      stripTrailingCommas(stripJsonc(readFileSync(lvPath, 'utf8'))),
    ) as CourseDoc
    stages = levelDoc.stages
  }
  if (!Array.isArray(stages) || stages.length === 0) fail(`课程没有 stages: ${courseArg}`)
  return {
    arg: courseArg,
    path,
    stages,
    env: {
      difficulty: doc.difficulty ?? levelDoc?.difficulty ?? 'hard',
      maxTicks: doc.max_ticks ?? levelDoc?.max_ticks ?? 36000,
      lives: doc.player?.lives ?? levelDoc?.player?.lives ?? 3,
      level: doc.player?.level ?? levelDoc?.player?.level ?? 0,
    },
  }
}

interface EvalRow {
  id?: number
  label?: string
  stageId?: number
  stageName?: string
  seed?: number
  outcome?: string
  win?: boolean
  ticks?: number
  kills?: number
  powerUpsCollected?: number
  playerDamageTaken?: number
  lives?: number
  baseAlive?: number
  cellsVisited?: number
  [k: string]: unknown
}

function loadRows(path: string): EvalRow[] {
  const abs = repoPath(path)
  if (!existsSync(abs)) fail(`文件不存在: ${path}`)
  const text = readFileSync(abs, 'utf8').trim()
  if (!text) return []
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as EvalRow)
}

function rowsById(rows: EvalRow[]): Map<number, EvalRow> {
  const m = new Map<number, EvalRow>()
  let order = 0
  for (const row of rows) {
    const id = typeof row.id === 'number' && Number.isInteger(row.id) ? row.id : order++
    m.set(id, row)
  }
  return m
}

function isWin(r: EvalRow | undefined): boolean {
  return r?.win === true
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function fmtRow(r: EvalRow | undefined): string {
  if (!r) return 'missing'
  const out = isWin(r) ? 'W' : (r.outcome ?? 'L')
  const lives = r.lives ?? '?'
  const base = r.baseAlive === undefined ? '?' : String(r.baseAlive)
  return `${out} t=${r.ticks ?? '?'} k=${r.kills ?? '?'} dmg=${r.playerDamageTaken ?? '?'} pu=${r.powerUpsCollected ?? '?'} lives=${lives} base=${base}`
}

type FlipKind = 'lost' | 'gained'

interface FlipDetail {
  id: number
  kind: FlipKind
  stageId: number
  stageLocal: number
  stageName: string
  seed: number
  severity: number
  ref: EvalRow
  cur: EvalRow
}

/**
 * 分歧严重度：越大表示新旧版本在这一局的进程/结果差得越远。
 * 口径可解释、确定性：tick 差 + 200×击杀差 + 100×道具差 + 50×承伤百点差
 * + 300×剩余命差 + 100×访问格差 + 结果/基地状态差。
 */
function severityScore(ref: EvalRow, cur: EvalRow): number {
  return (
    Math.abs(num(cur.ticks) - num(ref.ticks)) +
    200 * Math.abs(num(cur.kills) - num(ref.kills)) +
    100 * Math.abs(num(cur.powerUpsCollected) - num(ref.powerUpsCollected)) +
    50 * Math.abs(Math.round((num(cur.playerDamageTaken) - num(ref.playerDamageTaken)) / 100)) +
    300 * Math.abs(num(cur.lives) - num(ref.lives)) +
    100 * Math.abs(num(cur.cellsVisited) - num(ref.cellsVisited)) +
    (String(cur.outcome ?? '') !== String(ref.outcome ?? '') ? 50 : 0) +
    (num(cur.baseAlive) !== num(ref.baseAlive) ? 400 : 0)
  )
}

function makeFlip(id: number, ref: EvalRow, cur: EvalRow, stagesLen: number): FlipDetail | null {
  const rw = isWin(ref)
  const cw = isWin(cur)
  if (rw === cw) return null
  const stageLocal = typeof ref.stageId === 'number' ? ref.stageId - 2000 : id % stagesLen
  return {
    id,
    kind: rw && !cw ? 'lost' : 'gained',
    stageId: ref.stageId ?? cur.stageId ?? 2000 + stageLocal,
    stageLocal: Number.isInteger(stageLocal) ? stageLocal : id % stagesLen,
    stageName: ref.stageName ?? cur.stageName ?? '?',
    seed: ref.seed ?? cur.seed ?? 0,
    severity: severityScore(ref, cur),
    ref,
    cur,
  }
}

function comparePools(
  refMap: Map<number, EvalRow>,
  curMap: Map<number, EvalRow>,
  stagesLen: number,
): { flips: FlipDetail[]; missing: number } {
  const flips: FlipDetail[] = []
  let missing = 0
  for (const [id, ref] of refMap) {
    const cur = curMap.get(id)
    if (!cur) {
      missing++
      continue
    }
    const flip = makeFlip(id, ref, cur, stagesLen)
    if (flip) flips.push(flip)
  }
  return { flips, missing }
}

function sortFlips(flips: FlipDetail[]): FlipDetail[] {
  return [...flips].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'lost' ? -1 : 1
    if (a.severity !== b.severity) return b.severity - a.severity
    return a.id - b.id
  })
}

function stageLocalFromRow(row: EvalRow, id: number, stagesLen: number): number {
  if (typeof row.stageId === 'number') return row.stageId - 2000
  return id % stagesLen
}

// ---------------- flips ----------------

function cmdFlips(): void {
  const refPath = opt('ref')
  const curPath = opt('cur')
  if (!refPath || !curPath) fail('flips 需要 --ref <jsonl> 与 --cur <jsonl>')
  const course = loadCourse(opt('course') ?? DEFAULT_COURSE)
  const refMap = rowsById(loadRows(refPath))
  const curMap = rowsById(loadRows(curPath))
  const { flips, missing } = comparePools(refMap, curMap, course.stages.length)
  const sorted = sortFlips(flips)
  const negative = sorted.filter((f) => f.kind === 'lost')
  const gained = sorted.filter((f) => f.kind === 'gained')
  const limit = intOpt('limit', 30)
  const onlyNeg = flag('negative-only')
  const shown = onlyNeg ? negative : [...negative, ...gained]

  if (flag('json')) {
    console.log(
      JSON.stringify(
        {
          ref: refPath,
          cur: curPath,
          refGames: refMap.size,
          curGames: curMap.size,
          refWins: [...refMap.values()].filter(isWin).length,
          curWins: [...curMap.values()].filter(isWin).length,
          negative: negative.length,
          gained: gained.length,
          net: gained.length - negative.length,
          missing,
          flips: shown.map((f) => ({
            id: f.id,
            kind: f.kind,
            stageId: f.stageId,
            stageLocal: f.stageLocal,
            stageName: f.stageName,
            seed: f.seed,
            severity: f.severity,
            ref: {
              win: isWin(f.ref),
              outcome: f.ref.outcome,
              ticks: f.ref.ticks,
              kills: f.ref.kills,
              playerDamageTaken: f.ref.playerDamageTaken,
              powerUpsCollected: f.ref.powerUpsCollected,
              lives: f.ref.lives,
              baseAlive: f.ref.baseAlive,
            },
            cur: {
              win: isWin(f.cur),
              outcome: f.cur.outcome,
              ticks: f.cur.ticks,
              kills: f.cur.kills,
              playerDamageTaken: f.cur.playerDamageTaken,
              powerUpsCollected: f.cur.powerUpsCollected,
              lives: f.cur.lives,
              baseAlive: f.cur.baseAlive,
            },
          })),
        },
        null,
        2,
      ),
    )
    return
  }

  console.log(`ref  ${refPath}: n=${refMap.size} win=${[...refMap.values()].filter(isWin).length}`)
  console.log(`cur  ${curPath}: n=${curMap.size} win=${[...curMap.values()].filter(isWin).length}`)
  console.log(
    `flips: negative(lost) ${negative.length}  gained ${gained.length}  net ${gained.length - negative.length >= 0 ? '+' : ''}${gained.length - negative.length}  missing ${missing}`,
  )
  if (negative.length) {
    console.log('\nnegative flips (ref W -> cur L)，按分歧严重度排序:')
    for (const [i, f] of negative.slice(0, limit).entries()) {
      console.log(
        `  #${i + 1} id=${f.id} stage=${f.stageName} local=${f.stageLocal} stageId=${f.stageId} seed=${f.seed} severity=${f.severity}`,
      )
      console.log(`      ref[${fmtRow(f.ref)}]`)
      console.log(`      cur[${fmtRow(f.cur)}]`)
    }
    if (negative.length > limit) console.log(`  ...(+${negative.length - limit})`)
  }
  if (!onlyNeg && gained.length) {
    console.log('\ngained flips (ref L -> cur W)，按分歧严重度排序:')
    for (const [i, f] of gained.slice(0, limit).entries()) {
      console.log(
        `  #${i + 1} id=${f.id} stage=${f.stageName} local=${f.stageLocal} stageId=${f.stageId} seed=${f.seed} severity=${f.severity}`,
      )
      console.log(`      ref[${fmtRow(f.ref)}]`)
      console.log(`      cur[${fmtRow(f.cur)}]`)
    }
    if (gained.length > limit) console.log(`  ...(+${gained.length - limit})`)
  }
  if (negative[0]) {
    console.log(`\nnext trace:\n  bun tools/sim/rule-pool-debug.ts trace --id ${negative[0].id}`)
  }
}

// ---------------- trace ----------------

function fmtTraceLine(s: RuleTraceSample): string {
  const p = s.player
    ? `${s.player.col},${s.player.row} hp=${s.player.hp}/${s.player.maxHp} dir=${s.player.dir}` +
      (s.player.spawnTimer > 0 ? ` spawn=${s.player.spawnTimer}` : '') +
      (s.player.shieldTimer > 0 ? ` shield=${s.player.shieldTimer}` : '')
    : 'dead'
  const enemies =
    s.enemies
      .map(
        (e) =>
          `${e.id}:${e.kind}@${e.col},${e.row}:${e.dir}:hp${e.hp}${e.spawnTimer > 0 ? '*' : ''}`,
      )
      .join(';') || '-'
  const pus = s.powerUps.map((p) => `${p.id}:${p.type}@${p.col},${p.row}`).join(';') || '-'
  const ev = s.events.length ? ` ev=${s.events.join(',')}` : ''
  return (
    `t=${s.tick} ${s.state} p=[${p}] base=${s.baseAlive ? 'ok' : 'dead'}(${s.baseHp}) ` +
    `lives=${s.lives} kills=${s.kills} strat=${s.strategy || '-'} act=${s.activeGoal ?? '-'} ` +
    `goalCell=${s.goalCell ? `${s.goalCell.col},${s.goalCell.row}` : '-'} path=${s.pathLen} ` +
    `src=${s.moveSrc || '-'} move=${s.move ?? '-'} fire=${s.fire ? 1 : 0}` +
    `${s.fallback ? ' FALLBACK' : ''} goals=[${s.goals || '-'}] en=[${enemies}] pu=[${pus}]${ev}`
  )
}

function traceChangeKey(s: RuleTraceSample): string {
  return [
    s.state,
    s.player
      ? `${s.player.col},${s.player.row}:${s.player.dir}:${s.player.hp}:${s.player.alive}:${s.player.spawnTimer > 0}`
      : 'dead',
    s.baseAlive ? 1 : 0,
    s.baseHp,
    s.lives,
    s.kills,
    s.move,
    s.fire ? 1 : 0,
    s.moveSrc,
    s.strategy,
    s.activeGoal,
    s.goalCell ? `${s.goalCell.col},${s.goalCell.row}` : '-',
    s.goals,
    s.events.join(','),
    s.enemies.map((e) => `${e.id}:${e.kind}@${e.col},${e.row}:${e.hp}`).join(';'),
    s.powerUps.map((p) => `${p.id}:${p.type}@${p.col},${p.row}`).join(';'),
  ].join('|')
}

function cmdTrace(): void {
  const course = loadCourse(opt('course') ?? DEFAULT_COURSE)
  const stagesLen = course.stages.length
  let stageLocal: number | undefined
  if (opt('stage') !== undefined) stageLocal = intOpt('stage', 0)
  if (opt('stage-id') !== undefined) stageLocal = intOpt('stage-id', 2000) - 2000
  let seed: number | undefined = opt('seed') !== undefined ? intOpt('seed', 0) : undefined

  const idRaw = opt('id')
  if (idRaw !== undefined) {
    const id = intOpt('id', 0)
    const games = intOpt('games', DEFAULT_GAMES)
    const seed0 = intOpt('seed0', DEFAULT_SEED0)
    if (id < 0 || id >= games) fail(`--id=${id} 超出 --games=${games} 范围`)
    if (stageLocal === undefined) stageLocal = id % stagesLen
    if (seed === undefined) seed = seed0 + Math.floor(id / stagesLen)
  }
  if (stageLocal === undefined || seed === undefined) {
    fail('trace 需要 --id，或同时给 --stage <0-based> 与 --seed <seed>')
  }
  if (!Number.isInteger(stageLocal) || stageLocal < 0 || stageLocal >= stagesLen) {
    fail(`stageLocal=${stageLocal} 超出课程范围 0..${stagesLen - 1}`)
  }
  const stageId = 2000 + stageLocal
  const stageObj = course.stages[stageLocal]!
  const stage = decodeStageGrid(JSON.stringify(stageObj), stageId, seed)

  const from = intOpt('from', 0)
  const to = opt('to') !== undefined ? intOpt('to', 1e9) : 1e9
  const every = Math.max(1, intOpt('every', 1))
  const changesOnly = flag('changes')
  const ruleGoalJson = opt('rule-goal-json')
  const outPath = opt('out')
  const asJson = flag('json')
  const lines: string[] = []
  let samples = 0
  let printed = 0
  let lastKey = ''

  const res = runRuleTraceOne({
    stage,
    seed,
    difficulty: course.env.difficulty,
    maxTicks: course.env.maxTicks,
    lives: course.env.lives,
    level: course.env.level,
    ...(ruleGoalJson ? { ruleGoalOverride: JSON.parse(ruleGoalJson) } : {}),
    ruleTrace: (sample) => {
      samples++
      if (sample.tick < from || sample.tick > to) return
      if ((sample.tick - from) % every !== 0) return
      if (changesOnly) {
        const key = traceChangeKey(sample)
        if (key === lastKey) return
        lastKey = key
      }
      printed++
      if (outPath || asJson) lines.push(JSON.stringify(sample))
      else console.log(fmtTraceLine(sample))
    },
  })

  if (outPath) {
    const abs = repoPath(outPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, lines.join('\n') + (lines.length ? '\n' : ''))
  } else if (asJson) {
    for (const line of lines) console.log(line)
  }
  const summary =
    `RESULT stageLocal=${stageLocal} stageId=${stageId} seed=${seed} ` +
    `outcome=${res.outcome} win=${res.win} ticks=${res.ticks} kills=${res.kills} ` +
    `lives=${res.lives ?? '?'} baseAlive=${res.baseAlive ?? '?'} ` +
    `damage=${res.playerDamageTaken} powerUps=${res.powerUpsCollected} ` +
    `traceSamples=${samples} printed=${printed}` +
    (outPath ? ` out=${outPath}` : '')
  if (outPath || asJson) console.error(summary)
  else console.log(summary)
}

// ---------------- rerun ----------------

function parseIdArgs(): number[] | null {
  const parts: string[] = []
  const csv = opt('ids')
  if (csv !== undefined) parts.push(csv)
  const idsFile = opt('ids-file')
  if (idsFile) {
    const abs = repoPath(idsFile)
    if (!existsSync(abs)) fail(`--ids-file 不存在: ${idsFile}`)
    parts.push(readFileSync(abs, 'utf8'))
  }
  if (parts.length === 0) return null
  const ids: number[] = []
  for (const tok of parts.join(',').split(/[\s,]+/)) {
    if (!tok) continue
    const n = Number(tok)
    if (!Number.isInteger(n) || n < 0) fail(`非法 game id '${tok}'`)
    ids.push(n)
  }
  return [...new Set(ids)].sort((a, b) => a - b)
}

function signed(n: number): string {
  return n >= 0 ? `+${n}` : String(n)
}

function cmdRerun(): void {
  const refPath = opt('ref')
  if (!refPath) fail('rerun 需要 --ref <baseline.jsonl>')
  const curPath = opt('cur')
  const course = loadCourse(opt('course') ?? DEFAULT_COURSE)
  const seed0 = intOpt('seed0', DEFAULT_SEED0)
  const games = intOpt('games', DEFAULT_GAMES)
  const jobs = Math.max(1, intOpt('jobs', DEFAULT_JOBS))
  const refMap = rowsById(loadRows(refPath))
  const curMap = curPath ? rowsById(loadRows(curPath)) : null
  const explicitIds = parseIdArgs()
  const negativeOnly = flag('negative-only')
  let flips: FlipDetail[] | null = null
  let flipById = new Map<number, FlipDetail>()
  if (refMap && curMap) {
    const cmp = comparePools(refMap, curMap, course.stages.length)
    flips = sortFlips(cmp.flips)
    flipById = new Map(flips.map((f) => [f.id, f]))
  }
  let ids: number[]
  if (explicitIds) {
    ids = explicitIds
    if (negativeOnly) {
      ids = ids.filter((id) => {
        const f = flipById.get(id)
        return f ? f.kind === 'lost' : isWin(refMap.get(id))
      })
    }
  } else {
    if (!flips) fail('rerun 需要 --cur <last-full.jsonl>，或显式给 --ids/--ids-file')
    const selected = negativeOnly ? flips.filter((f) => f.kind === 'lost') : flips
    ids = selected.map((f) => f.id)
  }
  for (const id of ids) {
    if (id < 0 || id >= games) fail(`game id=${id} 超出 --games=${games} 范围`)
  }
  if (ids.length === 0) {
    console.log('flip rerun: no flips selected（没有需要重跑的翻转局）')
    return
  }

  const cacheArg = opt('cache') ?? 'tmp/rule-flips.jsonl'
  const cachePath = repoPath(cacheArg)
  const metaPath = `${cachePath}.meta.json`
  const ruleGoalJson = opt('rule-goal-json') ?? ''
  const meta = {
    version: 1,
    codeHash: computeCodeHash(),
    course: course.path,
    seed0,
    games,
    policy: 'rule',
    ruleGoalJson,
  }
  let metaMatches = false
  let cacheNote = '缓存不存在，新建'
  if (existsSync(cachePath)) {
    if (!existsSync(metaPath)) {
      cacheNote = '旧缓存缺少 .meta.json，忽略并重跑'
    } else {
      try {
        const old = JSON.parse(readFileSync(metaPath, 'utf8')) as {
          codeHash?: string
          course?: string
          seed0?: number
          games?: number
          policy?: string
          ruleGoalJson?: string
        }
        metaMatches =
          old.codeHash === meta.codeHash &&
          old.course === meta.course &&
          old.seed0 === seed0 &&
          old.games === games &&
          old.policy === meta.policy &&
          (old.ruleGoalJson ?? '') === meta.ruleGoalJson
        cacheNote = metaMatches
          ? '缓存 meta 匹配，复用已跑翻转局'
          : '缓存已过期（codeHash/course/seed 变了），重跑全部翻转局'
      } catch {
        cacheNote = '缓存 meta 损坏，忽略并重跑'
      }
    }
  }
  const cacheRows = new Map<number, EvalRow>()
  if (metaMatches) {
    for (const row of loadRows(cacheArg)) {
      if (typeof row.id === 'number' && Number.isInteger(row.id)) cacheRows.set(row.id, row)
    }
  }
  console.error(`[rule-pool-debug] ${cacheNote}: ${cacheArg}`)
  const missing = ids.filter((id) => !cacheRows.has(id))

  if (missing.length > 0) {
    const tmpRoot = repoPath('tmp')
    mkdirSync(tmpRoot, { recursive: true })
    const tmpDir = mkdtempSync(join(tmpRoot, 'rule-pool-debug-'))
    try {
      const idsFile = join(tmpDir, 'ids.txt')
      const partOut = join(tmpDir, 'part.jsonl')
      writeFileSync(idsFile, missing.join('\n') + '\n')
      console.error(`[rule-pool-debug] 运行 ${missing.length} 个翻转局...`)
      const proc = spawnEvalCourse([
        '--course',
        course.path,
        '--policy',
        'rule',
        '--games',
        String(games),
        '--seed0',
        String(seed0),
        '--jobs',
        String(jobs),
        '--ids-file',
        idsFile,
        '--out',
        partOut,
        ...(ruleGoalJson ? ['--rule-goal-json', ruleGoalJson] : []),
      ])
      if (proc.error) fail(`调用 eval-course-ckpt 失败: ${proc.error.message}`, 1)
      if (proc.status !== 0) fail(`eval-course-ckpt 退出码 ${proc.status}`, 1)
      const part = loadRows(partOut)
      if (part.length !== missing.length) {
        fail(`翻转局结果数不完整: got ${part.length}, expect ${missing.length}`, 1)
      }
      for (const row of part) {
        if (typeof row.id !== 'number') fail('结果行缺少 id', 1)
        cacheRows.set(row.id, row)
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
    mkdirSync(dirname(cachePath), { recursive: true })
    const allRows = [...cacheRows.values()].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    writeFileSync(cachePath, allRows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n')
  } else {
    console.error(`[rule-pool-debug] 全部 ${ids.length} 局命中缓存，无需重跑`)
  }

  // 汇总：以 ref（旧基线满池）为净胜基准；cur 仅作分类/参考。
  let newWins = 0
  let refWins = 0
  let curWins = 0
  let fixed = 0
  let stillLost = 0
  let heldGain = 0
  let regressed = 0
  const details: Array<{
    id: number
    kind: string
    stageName: string
    stageLocal: number
    stageId: number
    seed: number
    severity: number
    ref: EvalRow
    cur?: EvalRow
    now: EvalRow
    tag: string
  }> = []
  for (const id of ids) {
    const ref = refMap.get(id)
    const cur = curMap?.get(id)
    const now = cacheRows.get(id)
    if (!ref) fail(`ref 缺少 id=${id}`, 1)
    if (!now) fail(`缓存缺少 id=${id}`, 1)
    const rw = isWin(ref)
    const cw = cur ? isWin(cur) : false
    const nw = isWin(now)
    if (rw) refWins++
    if (cur && cw) curWins++
    if (nw) newWins++
    let tag
    if (cur) {
      if (rw && !cw) {
        if (nw) {
          fixed++
          tag = 'FIXED'
        } else {
          stillLost++
          tag = 'STILL_LOST'
        }
      } else if (!rw && cw) {
        if (nw) {
          heldGain++
          tag = 'HELD_GAIN'
        } else {
          regressed++
          tag = 'REGRESSED'
        }
      } else {
        tag = nw ? 'WIN' : 'LOSE'
      }
    } else {
      tag = nw ? 'WIN' : 'LOSE'
    }
    const f = flipById.get(id)
    const refStageLocal = stageLocalFromRow(ref, id, course.stages.length)
    details.push({
      id,
      kind: f?.kind ?? (rw && cur && !cw ? 'lost' : rw === false && cur && cw ? 'gained' : '-'),
      stageName: ref.stageName ?? cur?.stageName ?? '?',
      stageLocal: f?.stageLocal ?? refStageLocal,
      stageId: ref.stageId ?? 2000 + refStageLocal,
      seed: ref.seed ?? seed0 + Math.floor(id / course.stages.length),
      severity: f?.severity ?? (cur ? severityScore(ref, cur) : 0),
      ref,
      ...(cur ? { cur } : {}),
      now,
      tag,
    })
  }
  details.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'lost' ? -1 : a.kind === 'gained' ? 1 : -1
    if (a.severity !== b.severity) return b.severity - a.severity
    return a.id - b.id
  })
  const limit = intOpt('limit', 50)
  const netRef = newWins - refWins
  const netCur = curMap ? newWins - curWins : null
  console.log(
    `flip rerun: n=${ids.length} ran=${missing.length} reused=${ids.length - missing.length} cache=${cacheArg}`,
  )
  for (const d of details.slice(0, limit)) {
    console.log(
      `  id=${d.id} ${d.kind} stage=${d.stageName} local=${d.stageLocal} stageId=${d.stageId} seed=${d.seed} sev=${d.severity} [${d.tag}]`,
    )
    console.log(`      ref[${fmtRow(d.ref)}]`)
    if (d.cur) console.log(`      cur[${fmtRow(d.cur)}]`)
    console.log(`      new[${fmtRow(d.now)}]`)
  }
  if (details.length > limit) console.log(`  ...(+${details.length - limit})`)
  console.log(
    `summary: fixed=${fixed} still_lost=${stillLost} held_gain=${heldGain} regressed=${regressed}` +
      ` | newWins=${newWins} refWins=${refWins} net_vs_ref=${signed(netRef)}` +
      (netCur === null ? '' : ` net_vs_cur=${signed(netCur)}`),
  )

  if (netRef > 0) {
    console.log(
      'VERDICT: NET WIN (vs ref) -> run full pool with reuse (already-run flips skipped):',
    )
    console.log(
      `  bun tools/aot-run.ts tools/sim/eval-course-ckpt.ts --course ${course.arg} --policy rule --games ${games} ` +
        `--seed0 ${seed0} --jobs ${jobs} --reuse-jsonl ${cacheArg} --out tmp/rule-hard-<tag>.jsonl`,
    )
  } else {
    console.log('VERDICT: NOT NET WIN (vs ref) -> continue debugging another severe negative flip:')
    const remainingNegative = details
      .filter((d) => isWin(d.ref) && !isWin(d.now))
      .sort((a, b) => b.severity - a.severity || a.id - b.id)
    if (remainingNegative.length) {
      console.log(
        `remaining negative flips: ${remainingNegative
          .slice(0, 5)
          .map((d) => `id=${d.id}(sev=${d.severity})`)
          .join(', ')}`,
      )
      console.log(
        `next trace:\n  bun tools/sim/rule-pool-debug.ts trace --id ${remainingNegative[0]!.id}`,
      )
    } else {
      console.log('no negative flip remains; net is 0 — inspect details before full pool')
    }
  }
}

// ---------------- entry ----------------

if (!mode || mode === 'help' || mode === '--help' || mode === '-h') {
  console.log(USAGE)
  process.exit(mode ? 0 : 2)
}
if (mode === 'flips') cmdFlips()
else if (mode === 'trace') cmdTrace()
else if (mode === 'rerun') cmdRerun()
else fail(`未知子命令 '${mode}'（支持 flips|trace|rerun）`)

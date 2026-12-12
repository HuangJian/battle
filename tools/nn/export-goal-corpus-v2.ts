/**
 * export-goal-corpus-v2.ts — v2 事件感知训练语料导出。
 *
 * 输入：
 *   - 人类 replay NDJSON（默认 x89）
 *   - v2 逐 tick 标签 labels.ndjson（export-goal-labels-v2.ts 产物）
 *
 * 采样（`--events` 选层，默认 `t1,t2,t4`；`--events all` = 五层全开）：
 *   - **事件锚点只采该拍本身**（`ANCHOR_DILATE = 0`，§256：边界是软的，邻拍标签不是「对/错」对照）
 *   - T1 动作侧：move 变向 / fire 起·停 / hold 起·停 / 同拍复合切换 / 道具键按
 *   - T2 引擎结果：玩家真发射 / 承伤 / 掉命 / 无敌起止 / 星级变化
 *   - T3 世界侧：敌出生 / 道具出现·寿命档跳变·消失 / 砖钢被毁 / 基地被毁 /
 *                EMP·freeze 起止 / 敌命中·敌死亡（`enemy_shot` 已退役，既不记位也不锚）
 *   - T4 目标侧：goal 签名变化 / SHOOT 目标弹开火帧（`DEFEND_CAND` 只记位、不当锚点，§256）
 *   - 锚点之间的空洞按 **K=12 拍**（`--k-gap`）均匀补样，头段/尾段同样算空洞；
 *     每局自检「最长未采样跨度 ≤ K」，违反直接抛
 *   - T5 负样本不算锚点，只落标记：世界/引擎事件发生但动作与上一拍完全相同
 *
 * ⚠ 与旧版的差异：10 拍全局网格与「事件独占 ≤60% 抽稀」已删除（§255），锚点膨胀已归零（§256）
 * ⇒ 旧命令产出的语料不再逐字节一致。manifest 的 `samplingRule` / `events` / `kGap`
 * 记录了实际口径，跨版本对比必须核对这几项。
 *
 * 每局输出 shard：
 *   obs/gameXX.npy      [n,17,26,26] u1
 *   scalars/gameXX.npy  [n,46] f4
 *   label_valid/gameXX.npy [n,8] u1   index 1..7 = PICKUP/NAVIGATE/DEFEND/FREEZE/CARVE/SHOOT/HUNT
 *   label_cell/gameXX.npy  [n,8] u2   row*26+col
 *   defend_count/gameXX.npy [n] u1    DEFEND 候选数（0..64）
 *   defend_cell/gameXX.npy  [n,64] u2 DEFEND 候选格（row*26+col，空位补 0xffff）
 *   entities/gameXX.npy     [n,17,16] f4  obs-encoder P′-5 entity tokens
 *   entity_mask/gameXX.npy  [n,17] u1
 *   action/gameXX.npy     [n,3] u1    该 sample 的人类 v6 动作三元组
 *   prev_action/gameXX.npy [n,3] u1   **上一拍**的动作三元组（逐 tick 真值，不是上一条样本；t=0 为 0）
 *   tick/gameXX.npy       [n] u2      该 sample 对应的 tick（事件采样下不连续）
 *   shoot_hit/gameXX.npy    [n] u1    该 sample 的 SHOOT/HUNT 标签是否真命中
 *   shoot_slot/gameXX.npy   [n] u1    命中敌人所在的 enemy token 槽（0..3；255=无）
 *   shoot_intercept/gameXX.npy [n,4] u2 各 enemy 槽解码格（命中=碰撞格，未命中=最近路径格）
 *   shoot_inflight/gameXX.npy [n] u1 1 = 开火原点是在飞子弹
 *   shoot_spawn/gameXX.npy [n] u1   1 = 当前 sample 是目标子弹的开火帧
 *   ev_t1/gameXX.npy  [n] u1   动作侧锚点子类位标志
 *   ev_t2/gameXX.npy  [n] u1   引擎结果子类位标志
 *   ev_t3/gameXX.npy  [n] u2   世界侧事件子类位标志
 *   ev_t4/gameXX.npy  [n] u1   目标侧锚点子类位标志
 *   ev_t5/gameXX.npy  [n] u1   1 = 事件发生但动作同上拍（correct-ignore 负样本）
 *   fire_event/gameXX.npy [n] u1 1 = 该拍引擎真的生成了一颗玩家子弹（全量，不看命中）
 *   goal_<field>/gameXX.npy 外部 goal token（S2；`--stream` 时每拍一行）
 *   meta/gameXX.json
 *
 * 用法：
 *   bun tools/nn/export-goal-corpus-v2.ts --labels tmp/goal-labels-v2 --out tmp/goal-corpus-v2
 *   bun tools/nn/export-goal-corpus-v2.ts --labels tmp/goal-labels-v2 --out tmp/goal-corpus-v2v \
 *       --events all
 *   bun tools/nn/export-goal-corpus-v2.ts --labels tmp/goal-labels-v2 --out tmp/goal-corpus-v2-s2 \
 *       --stream --limit 2
 *
 * `--stream`：K=1 逐拍语料（S2 / plan D18，2026-12-09 已撤回为诊断通道）。goal token
 * 从 10 拍决策边界取，逐拍持有到下一个边界；action 仍是该拍的人类 v6 动作。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { withFrozenIdCounterForDiagnostics } from '../../src/game/ids'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { GRID, CELL, BULLET, POWERUP_TIMEOUT_MS } from '../../src/constants'
import { ReplayInput } from '../../src/replay/ReplayInput'
import { parseReplayFile } from '../../src/replay/file'
import type { InputFrame, Replay } from '../../src/replay/types'
import { unpackFrames } from '../../src/replay/pack'
import { restoreWorld } from '../../src/snapshot/WorldSerializer'
import type { PowerUp } from '../../src/types'
import {
  ObsEncoder,
  OBS_CHANNELS,
  BOARD,
  SCALAR_DIM,
  ENTITY_TOKENS,
  ENTITY_FEAT_DIM,
} from '../../src/nn/obs-encoder'
import { writeNpy } from '../../src/nn/npy'
import { corridorCells } from '../../src/nn/danger-metrics'

const DEFAULT_FILE = resolve(import.meta.dir, '../../nn-demo/human-classic35-hard-x104.ndjson')
const LABEL_VERSION = 'v2.9'
/** DEFEND 候选上限（与 labeler 的 cap 64 一致）；不足补 0xffff。 */
const DEFEND_K = 64
const EMPTY_CELL = 0xffff
const SHOOT_TYPE = 6
const HUNT_TYPE = 7
const DIR_INDEX: Record<string, number> = { up: 0, down: 1, left: 2, right: 3 }
const DIRV: Record<string, { x: number; y: number }> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
}
/** S2 外部 goal token：4 槽、8 维连续特征（type 走 embedding，不在这 8 维里）。 */
const GOAL_SLOTS = 4
const GOAL_FEAT_DIM = 8
/**
 * 外部 goal 的优先级：先防守/开火，再凿墙/拾取/巡航/冰冻。
 * 与 `src/ai/rule/goal-set.ts` 的 canonical 顺序一致（FREEZE 是 v2 标签，排在最后）。
 */
const GOAL_PRIORITY = [3, 6, 7, 5, 1, 2, 4]

// ============================================================
// 事件锚点字典（plan/spatial-goal-set-policy A.14）
//
// 五层各落一张位掩码，落盘后训练侧可以按位拆权重 / 拆评估：
//   T1 动作侧  → 「人类什么时候改主意」（输入层，纯 frames）
//   T2 引擎结果→ 「人类的输入是否真的落地」（cooldown / 承伤 / 掉命 / 无敌）
//   T3 世界侧  → 「场上发生了什么」（重放收集，event bus + 状态差分）
//   T4 目标侧  → 「标签集合什么时候变」（labels）
//   T5 负样本  → 「世界变了但人没动」⇒ 复制上一拍就是正确答案
//
// ⚠ T5 不是锚点：它不参与采样扩张，只做逐样本标记。
// ============================================================

/** `--events` 可选的锚点层。 */
export const EV_LAYERS = ['t1', 't2', 't3', 't4', 't5'] as const
export type EvLayer = (typeof EV_LAYERS)[number]

/** T1 动作侧子类（`ev_t1` u1 位标志）。 */
export const EV_T1 = {
  MOVE_CHANGE: 1,
  FIRE_ON: 2,
  FIRE_OFF: 4,
  HOLD_ON: 8,
  HOLD_OFF: 16,
  /** 同一拍有 ≥2 个分量变化（复合切换，例：转向+开火+开始原地转）。 */
  COMPOSITE: 32,
  /** guard / frenzy 道具键按下。 */
  ITEM_PRESS: 64,
  /**
   * 状态位（非边沿）：本拍按了方向键但前脸被挡（`corridorCells(dir,1)===0`）
   * = 顶墙 / 凿墙。与 `restrictAdvanceMask` 的 `hold[0]=0` 同一判据。
   */
  BLOCKED: 128,
} as const

/** T2 引擎结果（`ev_t2` u1 位标志）。 */
export const EV_T2 = {
  /** 引擎真的生成了一颗玩家子弹（fire 输入通过 cooldown 闸）。 */
  PLAYER_SHOT: 1,
  /** player_hit / player_damage（含 3★ 星盾消耗，不含护盾 bounce）。 */
  HURT: 2,
  LIFE_LOST: 4,
  /** 无敌开始（respawn spawnTimer 或 shield 道具）。 */
  SHIELD_ON: 8,
  SHIELD_OFF: 16,
  STAR_CHANGE: 32,
} as const

/** T3 世界侧（`ev_t3` u2 位标志）。 */
export const EV_T3 = {
  ENEMY_SPAWN: 1,
  // bit 2 已退役：`enemy_shot` 完全忽略（既不记位也不造锚点）。理由见 §255：
  // 每颗敌弹都锚 = 把「敌人在开火」这个持续状态密集重采一遍，实测占世界侧锚点
  // 的一半以上，全是冗余；「新威胁出现」的起始时刻由 ENEMY_SPAWN 与 T1 边沿覆盖，
  // 弹幕本身在 obs 通道里逐拍可见，不需要事件位。
  POWERUP_SPAWN: 4,
  /** 剩余寿命跨 5000ms 档（obs ch12 的 lifeBucket 0→1→2→3）。 */
  POWERUP_LIFE_TIER: 8,
  POWERUP_GONE: 16,
  /** 砖或钢被摧毁（`terrain_destroyed`，同弹同拍可多条）。 */
  TERRAIN_BROKEN: 32,
  BASE_DESTROYED: 64,
  EMP_ON: 128,
  EMP_OFF: 256,
  FREEZE_ON: 512,
  FREEZE_OFF: 1024,
  ENEMY_DEAD: 2048,
  /** 敌车被非致死命中（= 我这一枪打实了）。 */
  ENEMY_HIT: 4096,
} as const

/** T4 目标侧（`ev_t4` u1 位标志）。 */
export const EV_T4 = {
  /** 标签 type/target 集合（不含 DEFEND 候选）发生变化。 */
  GOAL_SIG: 1,
  /** DEFEND 候选格集合发生变化。 */
  DEFEND_CAND: 2,
  /** SHOOT/HUNT 标签的目标子弹开火帧（labeler 的 spawnTick == t）。 */
  SHOOT_SPAWN: 4,
} as const

/** T5 负样本（`ev_t5` u1）。 */
export const EV_T5 = {
  /** 该拍有 T2/T3 事件，但动作与上一拍完全相同 ⇒ 复制正确。 */
  COPY_OK: 1,
} as const

/**
 * 参与「制造锚点」的 T1 位。
 *
 * `BLOCKED` 被排除：它是**状态位**（顶墙可以连续 30 拍），当成锚点会让 4–5% 的拍
 * 全是顶墙样本、并把语料预算挤掉别的层。顶墙的**起始**本来就会被边沿捕获
 * （从前进/静止进入顶墙 ⇒ HOLD_ON 或 MOVE_CHANGE），位本身仍逐拍落盘供筛选用。
 */
const T1_ANCHOR_MASK = 0xff & ~EV_T1.BLOCKED

/**
 * 参与「制造锚点」的 T4 位。
 *
 * `DEFEND_CAND` 被排除：DEFEND 候选格集合随敌人移动逐拍漂移，它不是人类决策边界
 * （§256 实测：贡献 −2,060 条样本 / −6.9%，决策覆盖 +0），与已退役的 `enemy_shot` 同类。
 * 位仍逐拍落盘（`ev_t4`），供筛选/分析用。
 */
const T4_ANCHOR_MASK = 0xff & ~EV_T4.DEFEND_CAND

export interface LabelItem {
  type: number
  targetCol: number
  targetRow: number
  meta?: Record<string, number | string | boolean>
}

export interface LabelTick {
  tick: number
  labels: LabelItem[]
  /** DEFEND 候选格（row*GRID+col）；labeler 只在非空时落盘。 */
  defendCandidates?: number[]
}

export interface StreamGoalToken {
  type: number
  /** 0 none / 1 cell / 2 entity。 */
  kind: number
  /** row*GRID+col；无效 0xffff。 */
  cell: number
  /** 0..3；无效 255。 */
  slot: number
  valid: number
  /** 距离下一次 10 拍边界还剩几拍（1..10）。 */
  remaining: number
  dx: number
  dy: number
  dist: number
  los: number
}

function emptyGoalToken(): StreamGoalToken {
  return {
    type: 0,
    kind: 0,
    cell: EMPTY_CELL,
    slot: 255,
    valid: 0,
    remaining: 0,
    dx: 0,
    dy: 0,
    dist: 0,
    los: 0,
  }
}

/**
 * 从 10 拍边界的 label 集构造最多 4 个外部 goal token。
 *
 * `player` 是当前拍的中心格（与 labeler 的 cellOf 同口径）；`los` 注入以便单测。
 * `shootSlot` 是当前样本的 SHOOT/HUNT 敌槽（255=无），只作额外特征，不改变 cell。
 */
export function buildGoalTokens(
  labels: LabelItem[] | undefined,
  tick: number,
  player: { col: number; row: number },
  los: (c0: number, r0: number, c1: number, r1: number) => boolean,
  shootSlot = 255,
): StreamGoalToken[] {
  const out: StreamGoalToken[] = []
  const remaining = 10 - (((tick % 10) + 10) % 10)
  const byType = new Map<number, LabelItem>()
  for (const l of labels ?? []) byType.set(l.type, l)
  for (const type of GOAL_PRIORITY) {
    const l = byType.get(type)
    if (!l) continue
    const col = l.targetCol
    const row = l.targetRow
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) continue
    const kind = type === SHOOT_TYPE || type === HUNT_TYPE ? 2 : 1
    const slot = kind === 2 && shootSlot < 4 ? shootSlot : 255
    const dx = col - player.col
    const dy = row - player.row
    out.push({
      type,
      kind,
      cell: row * GRID + col,
      slot,
      valid: 1,
      remaining,
      dx,
      dy,
      dist: Math.abs(dx) + Math.abs(dy),
      los: los(player.col, player.row, col, row) ? 1 : 0,
    })
    if (out.length >= GOAL_SLOTS) break
  }
  while (out.length < GOAL_SLOTS) out.push(emptyGoalToken())
  return out
}

/** 玩家中心格到目标格的直线 LOS；目标格本身是砖/钢/基地不算遮挡（CARVE 要打它）。 */
function goalLos(world: World, c0: number, r0: number, c1: number, r1: number): boolean {
  const steps = Math.max(Math.abs(c1 - c0), Math.abs(r1 - r0)) * 2
  if (steps <= 0) return true
  for (let s = 1; s < steps; s++) {
    const f = s / steps
    const c = Math.round(c0 + (c1 - c0) * f)
    const r = Math.round(r0 + (r1 - r0) * f)
    if (c === c1 && r === r1) continue
    const tile = world.tileMap.grid[r]?.[c]
    if (tile === 'brick' || tile === 'steel' || tile === 'base') return false
  }
  return true
}

function parseArgs(): {
  file: string
  labels: string
  out: string
  limit: number
  stream: boolean
  events: Set<EvLayer>
  kGap: number
} {
  const argv = process.argv.slice(2)
  let file = DEFAULT_FILE
  let labels = 'tmp/goal-labels-v2'
  let out = 'tmp/goal-corpus-v2'
  let limit = 0
  let stream = false
  /** 默认 = v2 旧版的锚点集合（T1 输入边沿 / T2 开火帧 / T4 目标签名）。 */
  let events = new Set<EvLayer>(['t1', 't2', 't4'])
  let kGap = DEFAULT_K_GAP
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--labels') labels = argv[++i] ?? labels
    else if (a === '--out') out = argv[++i] ?? out
    else if (a === '--limit') limit = Math.max(0, Number(argv[++i] ?? limit))
    else if (a === '--stream') stream = true
    else if (a === '--k-gap') kGap = Math.max(0, Number(argv[++i] ?? kGap) || 0)
    else if (a === '--events') {
      const raw = (argv[++i] ?? '').toLowerCase().trim()
      if (raw === 'all') events = new Set<EvLayer>(EV_LAYERS)
      else if (raw === '' || raw === 'none') events = new Set<EvLayer>()
      else {
        const picked = raw
          .split(',')
          .map((s) => s.trim())
          .filter((s): s is EvLayer => (EV_LAYERS as readonly string[]).includes(s))
        if (picked.length === 0) throw new Error(`--events: 没有可识别的层 (${raw})`)
        events = new Set<EvLayer>(picked)
      }
    } else if (!a.startsWith('--')) file = a
  }
  return { file, labels, out, limit, stream, events, kGap }
}

function readLabels(path: string): Map<number, LabelTick[]> {
  const map = new Map<number, LabelTick[]>()
  const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/)
  for (const line of lines) {
    if (!line.trim()) continue
    const rec = JSON.parse(line) as {
      game: number
      tick: number
      labels: Array<{ type: number; targetCol: number; targetRow: number }>
      defendCandidates?: number[]
    }
    let arr = map.get(rec.game)
    if (!arr) {
      arr = []
      map.set(rec.game, arr)
    }
    arr[rec.tick] = { tick: rec.tick, labels: rec.labels, defendCandidates: rec.defendCandidates }
  }
  return map
}

/** 标签 type/target 签名（**不含** DEFEND 候选格）。 */
function goalSigOf(t: LabelTick | undefined): string {
  if (!t || t.labels.length === 0) return ''
  return t.labels
    .map((l) => `${l.type}:${l.targetCol},${l.targetRow}`)
    .sort()
    .join('|')
}

/** DEFEND 候选格签名（空 = ''）。 */
function candSigOf(t: LabelTick | undefined): string {
  const cands = t?.defendCandidates ?? []
  return cands.length === 0 ? '' : [...cands].sort((a, b) => a - b).join(',')
}

/** v6 动作三元组（= 语料 `action[n,3]` 的真值来源）。 */
export interface V6Actions {
  /** 0..3 = up/down/left/right。 */
  move4: Uint8Array
  /** 1 = 本拍不前进（只可能原地转向）。 */
  hold: Uint8Array
  /** 0 = 不打；2 = 转向后开火（语料口径）。 */
  fire: Uint8Array
}

/**
 * 由 (frames, 前路可走否, 决策时朝向) 推出 v6 动作三元组。
 *
 * **hold 的定义（用户裁定 2026-12-09）**：`hold=1` ⟺ 本拍**不前进**，判据是
 * `restrictAdvanceMask` 的同一条几何式 `corridorCells(dir, 1) === 0`（前脸被挡），
 * 或根本没按方向键（v6 的 move4 没有 STOP 类，站着不动只能靠 hold=1 + 面朝当前方向）。
 *
 * ⚠ 不能用「观测到位移 = 0」代替代替：转向中（`turnCooldownMs=200ms≈12 拍`）的拍
 * **位移为 0 但意图是前进**，标成 hold=1 会把「转向」教成「不要前进」。
 * 实测两者只有 1/3 重叠（x117 g0：零位移 215 拍里仅 67 拍前脸真被挡）。
 */
export function actionTriplesOf(
  ticks: number,
  frames: InputFrame[],
  holdAt: Uint8Array,
  facingAt: Array<string | null>,
): V6Actions {
  const move4 = new Uint8Array(ticks)
  const hold = new Uint8Array(ticks)
  const fire = new Uint8Array(ticks)
  for (let t = 0; t < ticks; t++) {
    const f = frames[t]
    const dir = f?.direction ?? null
    move4[t] = DIR_INDEX[dir ?? facingAt[t] ?? 'up'] ?? 0
    hold[t] = holdAt[t] ?? 0
    fire[t] = f?.firing ? 2 : 0
  }
  return { move4, hold, fire }
}

/**
 * T1：动作侧锚点（纯函数，边沿检测基于**语料动作三元组**，不是原始按键）。
 *
 * ⚠ 不能用 `InputFrame.hold` —— 那个字段是 v3/NN 回放专属，人类录像（schema v1）
 * 恒为 false（x100/x104/x117 实测 holdTicks = 0）。
 */
export function actionMasksOf(
  ticks: number,
  act: V6Actions,
  blockedAt: Uint8Array,
  frames: InputFrame[],
): Uint8Array {
  const mask = new Uint8Array(ticks)
  for (let t = 0; t < ticks; t++) {
    let bits = 0
    // t=0 没有「上一拍人类决策」，不造边沿锚点（网格已移除；t=0 只在其它层命中或 K 补样时入样）。
    if (t > 0) {
      let changes = 0
      if (act.move4[t] !== act.move4[t - 1]) {
        bits |= EV_T1.MOVE_CHANGE
        changes++
      }
      if (act.hold[t] !== act.hold[t - 1]) {
        bits |= act.hold[t] ? EV_T1.HOLD_ON : EV_T1.HOLD_OFF
        changes++
      }
      if (act.fire[t] !== act.fire[t - 1]) {
        bits |= act.fire[t] ? EV_T1.FIRE_ON : EV_T1.FIRE_OFF
        changes++
      }
      if (changes >= 2) bits |= EV_T1.COMPOSITE
    }
    // BLOCKED 是**状态**位（不是边沿）：这一拍按了方向但前脸被挡 = 顶墙/凿墙。
    if (blockedAt[t]) bits |= EV_T1.BLOCKED
    if (frames[t]?.guard || frames[t]?.frenzy) bits |= EV_T1.ITEM_PRESS
    mask[t] = bits
  }
  return mask
}

/** T4：目标侧锚点（labels）。 */
export function goalMasksOf(ticks: number, labels: LabelTick[]): Uint8Array {
  const mask = new Uint8Array(ticks)
  let prevSig = ''
  let prevCand = ''
  for (let t = 0; t < ticks; t++) {
    const lt = labels[t]
    const sig = goalSigOf(lt)
    if (sig !== prevSig) {
      mask[t] |= EV_T4.GOAL_SIG
      prevSig = sig
    }
    const cand = candSigOf(lt)
    if (cand !== prevCand) {
      mask[t] |= EV_T4.DEFEND_CAND
      prevCand = cand
    }
    // 开火帧（目标子弹 spawnTick）必须入样，供 spawn-only 监督/评估。
    if (lt && lt.labels.some((l) => Number(l.meta?.spawnTick ?? -1) === t)) {
      mask[t] |= EV_T4.SHOOT_SPAWN
    }
  }
  return mask
}

/** 启用的层里，该拍是否命中任一锚点。 */
function hasAnchor(
  t: number,
  events: Set<EvLayer>,
  t1: Uint8Array,
  t2: Uint8Array,
  t3: Uint16Array,
  t4: Uint8Array,
): boolean {
  if (events.has('t1') && t1[t]! & T1_ANCHOR_MASK) return true
  if (events.has('t2') && t2[t]) return true
  if (events.has('t3') && t3[t]) return true
  if (events.has('t4') && t4[t]! & T4_ANCHOR_MASK) return true
  return false
}

/**
 * 事件锚点膨胀半径（拍）。
 *
 * **= 0：只采锚点那一拍本身**（2026-12-09 定稿，§256）。曾经的 ±2（以及中间试验过的 ±1）
 * 不是「决策边界样本」而是**软边界上的重复采样**：
 * - 这局完全可观测、可预判（墙从开局就在、敌出生点固定、弹道可见），人是**按计划出手**，
 *   switch 前后几拍内「早一点 / 晚一点」都算对 ⇒ `t-1` 标成旧动作并不等于「旧动作仍然正确」，
 *   把它当硬负样本 = 用互相矛盾的标签教模型；
 * - 切换自带抖动：新动作只持续 ≤2 拍占 10%、≤5 拍占 25.3% ⇒ ±2 块每四次就有一次跨到
 *   另一个 switch，块内标签自相矛盾。
 *
 * 决策点的**覆盖**由锚点本身保证（100%），**静默态**由 K 补样保证；不靠邻拍膨胀。
 */
export const ANCHOR_DILATE = 0

/**
 * 事件间补样周期（拍）默认值。
 *
 * **12 不是随手取的**：`turnCooldownMs = 200ms ≈ 12 拍`（见 src/constants）。保证
 * 「任意未采样跨度 ≤ K」就等于保证**每个输入锁死窗至少被看见一次** —— 冷却期间
 * 人按着方向键但引擎不接受输入，这 12 拍的语义只能靠密度保住。换别的 K 没有这个
 * 物理含义。
 */
export const DEFAULT_K_GAP = 12

/**
 * 单局样本硬上限。超了**不抽稀事件块**（那会丢决策点），而是把补样周期 K 翻倍重算，
 * 直到装得下 —— 跨度不变量（最长未采样段 ≤ K）依然成立，只是网格变粗。
 */
export const MAX_SAMPLES_PER_GAME = 4000

export interface SamplePlan {
  ticks: number[]
  /** 每层的原始锚点 tick 数（膨胀前，便于复现与对账）。 */
  anchors: Record<EvLayer, number>
  /** 锚点 ±DILATE 合并后**覆盖**的拍数（= 事件样本数）。 */
  blockTicks: number
  /** 事件块之外、按 K 均匀补出来的拍数。 */
  gapTicks: number
  total: number
  /** 实际生效的补样周期（预算超限时会被自动放大）。0 = 关闭补样。 */
  kGap: number
  /** 最长未采样跨度（拍）。`kGap > 0` 时必须 ≤ `kGap`。 */
  maxGap: number
}

/** 在 `covered` 之外的每一段连续空洞里，按 K 均匀补 `floor(T/K)` 个点。 */
function fillGapsOf(covered: Uint8Array, k: number): number[] {
  const n = covered.length
  const fill: number[] = []
  if (k <= 0) return fill
  let t = 0
  while (t < n) {
    if (covered[t]) {
      t++
      continue
    }
    const a = t
    while (t < n && !covered[t]) t++
    const b = t - 1
    // 空洞长度 T = b - a + 1；补 cnt 个点后间距 = T/(cnt+1) ≤ K（因 cnt = floor(T/K)）。
    const T = b - a + 1
    const cnt = Math.floor(T / k)
    for (let i = 0; i < cnt; i++) {
      // (i+1)/(cnt+1) ∈ (0,1) ⇒ pos ∈ [a+1, b]，落在空洞内部，不会和事件块重叠。
      fill.push(a + Math.floor(((i + 1) * (T + 1)) / (cnt + 1)))
    }
  }
  return fill
}

/** 最长连续未采样跨度（拍）。 */
function maxGapOf(sampled: Uint8Array): number {
  let worst = 0
  let run = 0
  for (let t = 0; t < sampled.length; t++) {
    if (sampled[t]) {
      if (run > worst) worst = run
      run = 0
    } else run++
  }
  return Math.max(worst, run)
}

/**
 * 采样计划：**事件锚点（只采该拍本身）+ 事件间按 K 均匀补样**。
 *
 * 规则（§255 + §256）：
 * - 锚点 = 决策发生的那一拍（`ANCHOR_DILATE = 0`，不扩邻拍）；
 * - 相邻事件间隔 T ≤ K ⇒ 只采事件本身，中间不补；
 * - T > K ⇒ 在空洞里均匀补 `floor(T/K)` 个点，间距 ≤ K；
 * - **头段与尾段也是空洞**（虚拟边界 −1 / ticks）：首事件前的开局、末事件后的清场段
 *   同样按 K 补，否则「无处可去」的长静默态永远进不了语料；
 * - 间隔按**未覆盖跨度**量，不是事件中心距。
 *
 * 旧版是「10 拍全局网格 + 锚点膨胀」，网格在静默段和交火段花一样多的预算；本规则把
 * 密度交给事件、把兜底交给 K，**不再有全局网格**。
 *
 * 全过程无 RNG：同输入必得同输出。
 */
export function buildSampleTicks(
  ticks: number,
  t1: Uint8Array,
  t2: Uint8Array,
  t3: Uint16Array,
  t4: Uint8Array,
  events: Set<EvLayer>,
  kGap: number = DEFAULT_K_GAP,
): SamplePlan {
  const covered = new Uint8Array(ticks)
  const anchors: Record<EvLayer, number> = { t1: 0, t2: 0, t3: 0, t4: 0, t5: 0 }
  for (let t = 0; t < ticks; t++) {
    if (t1[t]! & T1_ANCHOR_MASK) anchors.t1++
    if (t2[t]) anchors.t2++
    if (t3[t]) anchors.t3++
    if (t4[t]! & T4_ANCHOR_MASK) anchors.t4++
    if (!hasAnchor(t, events, t1, t2, t3, t4)) continue
    for (let d = -ANCHOR_DILATE; d <= ANCHOR_DILATE; d++) {
      const x = t + d
      if (x >= 0 && x < ticks) covered[x] = 1
    }
  }
  let blockTicks = 0
  for (let t = 0; t < ticks; t++) if (covered[t]) blockTicks++

  // 预算超限 ⇒ K 翻倍重算（网格变粗），**绝不抽稀事件块**。
  // `k < ticks` 是终止条件：K 大到超过全长时空洞里已经补不出点，再翻倍没有意义
  // （事件块本身超预算时只能接受，因为丢事件块就是丢决策点）。
  let k = kGap
  let fill = fillGapsOf(covered, k)
  while (k > 0 && k < ticks && blockTicks + fill.length > MAX_SAMPLES_PER_GAME) {
    k *= 2
    fill = fillGapsOf(covered, k)
  }

  const sampled = covered.slice()
  for (const f of fill) sampled[f] = 1
  const all: number[] = []
  for (let t = 0; t < ticks; t++) if (sampled[t]) all.push(t)
  return {
    ticks: all,
    anchors,
    blockTicks,
    gapTicks: fill.length,
    total: all.length,
    kGap: k,
    maxGap: maxGapOf(sampled),
  }
}

interface ShotOrigin {
  x: number
  y: number
  w: number
  h: number
  speed: number
  dir: string
  /** true = 用的是场上正在飞的玩家子弹；false = 玩家枪口。 */
  fromBullet: boolean
  /** 玩家中心（entity token 的敌人排序基准）。 */
  px: number
  py: number
}

interface EnemyPhys {
  id: number
  x: number
  y: number
  w: number
  h: number
  speed: number
  dir: string
}

/**
 * 当前帧的“开火原点”：有玩家子弹在飞就用子弹（HUNT 按住期），
 * 否则用玩家枪口（预开火 tick / SHOOT）。
 */
function shotOrigin(world: World): ShotOrigin | null {
  const p = world.player
  if (!p || !p.alive) return null
  const px = p.x + p.w / 2
  const py = p.y + p.h / 2
  for (const b of world.bullets) {
    if (b.alive && b.isPlayer) {
      return {
        x: b.x,
        y: b.y,
        w: b.w,
        h: b.h,
        speed: b.speed,
        dir: b.dir,
        fromBullet: true,
        px,
        py,
      }
    }
  }
  const dv = DIRV[p.dir] ?? { x: 0, y: 0 }
  return {
    x: px + dv.x * (p.w / 2) - BULLET / 2,
    y: py + dv.y * (p.h / 2) - BULLET / 2,
    w: BULLET,
    h: BULLET,
    speed: p.bulletSpeed,
    dir: p.dir,
    fromBullet: false,
    px,
    py,
  }
}

/** 与 ObsEncoder.encodeEntities 完全相同的排序/截断（距离升序、平局 id）。 */
function enemySlots(world: World, px: number, py: number): EnemyPhys[] {
  const list: EnemyPhys[] = []
  for (const t of world.tanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    list.push({ id: t.id, x: t.x, y: t.y, w: t.w, h: t.h, speed: t.speed, dir: t.dir })
  }
  list.sort((a, b) => {
    const ax = a.x + a.w / 2 - px
    const ay = a.y + a.h / 2 - py
    const bx = b.x + b.w / 2 - px
    const by = b.y + b.h / 2 - py
    return ax * ax + ay * ay - (bx * bx + by * by) || a.id - b.id
  })
  return list.slice(0, 4)
}

function axisInterval(r0: number, size: number, v: number): [number, number] | null {
  if (v === 0) return r0 >= 0 && r0 <= size ? [-Infinity, Infinity] : null
  const t1 = (0 - r0) / v
  const t2 = (size - r0) / v
  return [Math.min(t1, t2), Math.max(t1, t2)]
}

/** 匀速直线扫掠 AABB：返回最早碰撞 tick；无碰撞 null。 */
function interceptTick(o: ShotOrigin, e: EnemyPhys): number | null {
  const bv = DIRV[o.dir]
  const ev = DIRV[e.dir]
  if (!bv || !ev || o.speed <= 0) return null
  const bx = o.x + o.w / 2
  const by = o.y + o.h / 2
  const minX = e.x - o.w / 2
  const maxX = e.x + e.w + o.w / 2
  const minY = e.y - o.h / 2
  const maxY = e.y + e.h + o.h / 2
  const vx = bv.x * o.speed - ev.x * e.speed
  const vy = bv.y * o.speed - ev.y * e.speed
  const ix = axisInterval(bx - minX, maxX - minX, vx)
  const iy = axisInterval(by - minY, maxY - minY, vy)
  if (!ix || !iy) return null
  const enter = Math.max(ix[0], iy[0], 0)
  const exit = Math.min(ix[1], iy[1])
  if (exit < enter) return null
  if (enter > 400) return null
  return enter
}

/** 从当前开火原点沿直线模拟子弹路径，直到砖/钢/基地或出界。 */
function bulletPath(
  world: World,
  o: ShotOrigin,
): Array<{ tick: number; cell: { col: number; row: number } }> {
  const bv = DIRV[o.dir]
  if (!bv || o.speed <= 0) return []
  const out: Array<{ tick: number; cell: { col: number; row: number } }> = []
  let x = o.x
  let y = o.y
  const maxTicks = Math.ceil((GRID * CELL) / o.speed) + 2
  for (let k = 1; k <= maxTicks; k++) {
    x += bv.x * o.speed
    y += bv.y * o.speed
    const col = Math.floor((x + o.w / 2) / CELL)
    const row = Math.floor((y + o.h / 2) / CELL)
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) break
    const tile = world.tileMap.grid[row][col]
    if (tile === 'brick' || tile === 'steel' || tile === 'base') break
    out.push({ tick: k, cell: { col, row } })
  }
  return out
}

/**
 * 每槽解码格：命中该敌人 → 碰撞时敌人格；未命中 → 子弹路径上离该敌人最近的路径格
 * （敌人按当前朝向/速度直线外推）。两者都无 → null。
 */
function decodeCell(
  o: ShotOrigin,
  e: EnemyPhys,
  path: Array<{ tick: number; cell: { col: number; row: number } }>,
): { col: number; row: number } | null {
  const t = interceptTick(o, e)
  if (t !== null) {
    const ev = DIRV[e.dir] ?? { x: 0, y: 0 }
    const cx = e.x + e.w / 2 + ev.x * e.speed * t
    const cy = e.y + e.h / 2 + ev.y * e.speed * t
    const col = Math.floor(cx / CELL)
    const row = Math.floor(cy / CELL)
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) return null
    return { col, row }
  }
  const ev = DIRV[e.dir] ?? { x: 0, y: 0 }
  let bestD = Number.POSITIVE_INFINITY
  let best: { col: number; row: number } | null = null
  for (const rec of path) {
    const cx = e.x + e.w / 2 + ev.x * e.speed * rec.tick
    const cy = e.y + e.h / 2 + ev.y * e.speed * rec.tick
    const ec = { col: Math.floor(cx / CELL), row: Math.floor(cy / CELL) }
    const d = Math.abs(rec.cell.col - ec.col) + Math.abs(rec.cell.row - ec.row)
    if (d < bestD) {
      bestD = d
      best = rec.cell
    }
  }
  return best
}

/** 道具剩余寿命档（与 obs ch12 的 lifeBucket 同口径：剩余/5000，夹到 3）。 */
function lifeTierOf(pu: PowerUp): number {
  const remaining = POWERUP_TIMEOUT_MS - pu.lifeTimer
  return Math.min(3, Math.floor(Math.max(0, remaining) / 5000))
}

function enemyIdsOf(world: World): Set<number> {
  const s = new Set<number>()
  for (const tk of world.tanks) if (tk.alive && tk.allegiance === 'enemy') s.add(tk.id)
  return s
}

function powerTiersOf(world: World): Map<number, number> {
  const m = new Map<number, number>()
  for (const pu of world.powerUps) if (pu.alive) m.set(pu.id, lifeTierOf(pu))
  return m
}

/** 玩家当前是否无敌（重生 spawn 保护 或 shield 道具）。 */
function shieldOnOf(world: World): boolean {
  const p = world.player
  return !!p && p.alive && ((p.shieldTimer ?? 0) > 0 || p.spawnTimer > 0)
}

function isTerminal(state: string): boolean {
  return state === 'stageclear' || state === 'victory' || state === 'gameover'
}

interface OpenedReplay {
  world: World
  sim: Simulation
  input: ReplayInput
}

/** 从 replay 的 initialSnapshot 起一个新世界（回放/语料/干跑共用同一套装配）。 */
function openReplay(replay: Replay): OpenedReplay {
  const world = new World()
  world.rng.reseed(replay.seed)
  const dkey = replay.metadata.difficulty || 'classic'
  world.difficultyKey = dkey
  world.difficulty = DIFFICULTIES[dkey] ?? DIFFICULTIES['classic']
  world.rules = RULES[dkey] ?? DEFAULT_RULES
  world.loadStageData(STAGES[replay.metadata.stage] ?? STAGES[0], 0)
  restoreWorld(world, replay.initialSnapshot)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input = input
  sim.input2 = input.input2 ?? null
  world.state = 'playing'
  return { world, sim, input }
}

export interface EventTimeline {
  /** T1 动作侧位标志（`EV_T1`）。 */
  t1: Uint8Array
  /** 引擎结果位标志（`EV_T2`）。 */
  t2: Uint8Array
  /** 世界侧位标志（`EV_T3`，u2）。 */
  t3: Uint16Array
  /** T5 负样本标记（`EV_T5`）。 */
  t5: Uint8Array
  /**
   * v6 动作三元组 —— 语料 `action[n,3]` 与 T1/T5 锚点的**唯一来源**。
   * 干跑算一次，第二遍直接抄，保证锚点判据与标签不会各算一套而漂移。
   */
  act: V6Actions
  /** 1 = 该拍引擎真的生成了玩家子弹。 */
  fireEvent: Uint8Array
  /**
   * 干跑实际推过的拍数 = 第二遍能编码的上界。
   *
   * labels.ndjson 的 tick 数可能**大于** replay 的可推拍数（labeler 有尾部 padding，
   * 且标签长度不保证 == totalTicks）；终局提前 break 也会砍尾巴。采样必须夹到
   * 这个上界，否则第二遍 `k !== n` 直接抛。
   */
  simTicks: number
}

/**
 * 干跑一遍确定性重放，收集 T1 / T2 / T3 / T5 时间线与 v6 动作三元组。
 *
 * 为什么要独立一遍：事件与「这一拍能不能前进」只有推进世界才知道，而采样集合必须在
 * 编码前定稿（编码是主要成本，不能逐拍编完再挑）。两遍行为必须完全一致 ⇒ 用
 * `withFrozenIdCounterForDiagnostics` 把进程级 id 计数器冻住，让第二遍拿到的实体
 * id 序列与「从没跑过这一遍」逐字节相同（`genId` 是 process-global，见 AGENTS §3；
 * 行为虽不读绝对 id，但 AI/渲染的平局用 id 排序，序列不同就可能翻转）。
 */
function buildEventTimeline(replay: Replay, ticks: number): EventTimeline {
  return withFrozenIdCounterForDiagnostics(() => {
    const { world, sim, input } = openReplay(replay)
    const frames = unpackFrames(replay.frames)?.p1 ?? []
    const t2 = new Uint8Array(ticks)
    const t3 = new Uint16Array(ticks)
    const fireEvent = new Uint8Array(ticks)
    const holdAt = new Uint8Array(ticks)
    const blockedAt = new Uint8Array(ticks)
    const facingAt: Array<string | null> = Array.from({ length: ticks }, () => null)

    let prevEnemies = enemyIdsOf(world)
    let prevPower = powerTiersOf(world)
    let prevLives = world.lives
    let prevStar = world.player?.level ?? 0
    let prevShield = shieldOnOf(world)
    let prevEmp = world.empTimer > 0
    let prevFreeze = world.freezeTimer > 0
    let simTicks = 0
    let lastFacing: string | null = world.player?.dir ?? 'up'

    for (let t = 0; t < ticks; t++) {
      if (input.isFinished) break
      // ---- 决策时快照：朝向 + 前脸是否被挡（= restrictAdvanceMask 的判据）----
      const p0 = world.player
      const dirNow = frames[t]?.direction ?? null
      facingAt[t] = p0?.dir ?? lastFacing
      const blocked =
        !!p0 && p0.alive && dirNow !== null && corridorCells(world, p0, dirNow, 1) === 0
      blockedAt[t] = blocked ? 1 : 0
      // hold=1 ⟺ 本拍不前进：没按方向键，或按了但前脸被挡，或根本没有可动的车体。
      holdAt[t] = !p0 || !p0.alive || dirNow === null || blocked ? 1 : 0
      if (p0) lastFacing = p0.dir

      sim.tick()
      input.advance()
      simTicks = t + 1
      // ---- 引擎事件：归属刚刚被 tick 掉的那一拍（= t，即 frames1[t] 的输入）----
      for (const e of world.consumeEvents()) {
        if (e.type === 'bullet_fired') {
          if (e.bullet.allegiance === 'player') {
            t2[t] |= EV_T2.PLAYER_SHOT
            fireEvent[t] = 1
          }
          // enemy 的弹**完全不记**（§255）：`enemy_shot` 已从 EV_T3 退役。
          // ally（守卫/诱饵）的弹不是人类的决策，也不是威胁源，同样不算。
        } else if (e.type === 'player_hit' || e.type === 'player_damage') {
          t2[t] |= EV_T2.HURT
        } else if (e.type === 'terrain_destroyed') {
          t3[t] |= EV_T3.TERRAIN_BROKEN
        } else if (e.type === 'base_destroyed') {
          t3[t] |= EV_T3.BASE_DESTROYED
        } else if (e.type === 'powerup_collected') {
          t3[t] |= EV_T3.POWERUP_GONE
        } else if (e.type === 'tank_destroyed') {
          if (e.tank.allegiance === 'enemy') t3[t] |= EV_T3.ENEMY_DEAD
        } else if (e.type === 'enemy_hit') {
          t3[t] |= EV_T3.ENEMY_HIT
        }
      }
      // ---- 状态差分：同样归属 t（对比的是 t-1 收尾时的世界）----
      const curEnemies = enemyIdsOf(world)
      for (const id of curEnemies) if (!prevEnemies.has(id)) t3[t] |= EV_T3.ENEMY_SPAWN
      prevEnemies = curEnemies

      const curPower = powerTiersOf(world)
      for (const [id, tier] of curPower) {
        const before = prevPower.get(id)
        if (before === undefined) t3[t] |= EV_T3.POWERUP_SPAWN
        else if (before !== tier) t3[t] |= EV_T3.POWERUP_LIFE_TIER
      }
      for (const id of prevPower.keys()) if (!curPower.has(id)) t3[t] |= EV_T3.POWERUP_GONE
      prevPower = curPower

      if (world.lives < prevLives) t2[t] |= EV_T2.LIFE_LOST
      prevLives = world.lives
      const star = world.player?.level ?? 0
      if (star !== prevStar) t2[t] |= EV_T2.STAR_CHANGE
      prevStar = star
      const shield = shieldOnOf(world)
      if (shield !== prevShield) t2[t] |= shield ? EV_T2.SHIELD_ON : EV_T2.SHIELD_OFF
      prevShield = shield

      const emp = world.empTimer > 0
      if (emp !== prevEmp) t3[t] |= emp ? EV_T3.EMP_ON : EV_T3.EMP_OFF
      prevEmp = emp
      const freeze = world.freezeTimer > 0
      if (freeze !== prevFreeze) t3[t] |= freeze ? EV_T3.FREEZE_ON : EV_T3.FREEZE_OFF
      prevFreeze = freeze

      if (isTerminal(world.state)) break
    }
    const act = actionTriplesOf(ticks, frames, holdAt, facingAt)
    const t1 = actionMasksOf(ticks, act, blockedAt, frames)
    const t5 = copyIgnoreOf(ticks, act, frames, t2, t3)
    return { t1, t2, t3, t5, act, fireEvent, simTicks }
  })
}

/**
 * T5 负样本：该拍有 T2/T3 事件，但**动作三元组**与上一拍完全相同 ⇒「世界变了人没动」，
 * 复制上一拍就是正确答案。t=0 不标（没有上一拍可比）。
 *
 * 口径 = 语料 `action[n,3]`：`[move4, hold, fire]` + 道具键。
 * **不比较 `InputFrame.hold` / `fireBeforeTurn`** —— 人类录听不懂这两个字段（恒 false），
 * 用了会让 T5 判据和语料动作标签对不上。
 */
export function copyIgnoreOf(
  ticks: number,
  act: V6Actions,
  frames: InputFrame[],
  t2: Uint8Array,
  t3: Uint16Array,
): Uint8Array {
  const mask = new Uint8Array(ticks)
  for (let t = 1; t < ticks; t++) {
    if (!t2[t] && !t3[t]) continue
    const same =
      act.move4[t] === act.move4[t - 1] &&
      act.hold[t] === act.hold[t - 1] &&
      act.fire[t] === act.fire[t - 1] &&
      (frames[t]?.guard ?? false) === (frames[t - 1]?.guard ?? false) &&
      (frames[t]?.frenzy ?? false) === (frames[t - 1]?.frenzy ?? false)
    if (same) mask[t] = EV_T5.COPY_OK
  }
  return mask
}

function main(): void {
  const args = parseArgs()
  const labelsPath = args.labels.endsWith('.ndjson') ? args.labels : `${args.labels}/labels.ndjson`
  const labelMap = readLabels(labelsPath)
  const lines = readFileSync(args.file, 'utf8').trim().split(/\r?\n/)
  const limit = args.limit > 0 ? Math.min(args.limit, lines.length) : lines.length
  for (const sub of [
    'obs',
    'scalars',
    'label_valid',
    'label_cell',
    'defend_count',
    'defend_cell',
    'entities',
    'entity_mask',
    'shoot_hit',
    'shoot_slot',
    'shoot_intercept',
    'shoot_inflight',
    'shoot_spawn',
    'ev_t1',
    'ev_t2',
    'ev_t3',
    'ev_t4',
    'ev_t5',
    'fire_event',
    'action',
    'prev_action',
    'tick',
    'goal_type',
    'goal_kind',
    'goal_cell',
    'goal_slot',
    'goal_valid',
    'goal_remaining',
    'goal_feat',
    'meta',
  ]) {
    mkdirSync(`${args.out}/${sub}`, { recursive: true })
  }
  const shards: Array<{
    game: number
    stage: number
    ticks: number
    samples: number
    seed: number
  }> = []
  let total = 0
  let totalFireEvents = 0
  let totalCopyOk = 0
  const anchorTotals: Record<EvLayer, number> = { t1: 0, t2: 0, t3: 0, t4: 0, t5: 0 }

  for (let game = 0; game < limit; game++) {
    const gameLabels = labelMap.get(game)
    if (!gameLabels) continue
    const parsed = parseReplayFile(lines[game])
    if ('error' in parsed) continue
    const replay = parsed.replay
    const meta = replay.metadata
    const ticks = gameLabels.length
    if (ticks === 0) continue
    // ---- 干跑一遍：拿 T2/T3 事件时间线，同时给出「能编码到哪一拍」的硬上界 ----
    // 必须无条件跑：labels 的 tick 数可以大于 replay 可推拍数（labeler 尾部 padding、
    // 终局提前 break），采样若越界，第二遍 `k !== n` 直接抛。
    const timeline = buildEventTimeline(replay, ticks)
    const usable = Math.min(ticks, timeline.simTicks)
    if (usable === 0) continue
    const t1Mask = args.events.has('t1') ? timeline.t1 : new Uint8Array(ticks)
    const t4Mask = args.events.has('t4') ? goalMasksOf(ticks, gameLabels) : new Uint8Array(ticks)
    const t2Mask = args.events.has('t2') ? timeline.t2 : new Uint8Array(ticks)
    const t3Mask = args.events.has('t3') ? timeline.t3 : new Uint16Array(ticks)
    const t5Mask = args.events.has('t5') ? timeline.t5 : new Uint8Array(ticks)

    const plan: SamplePlan = args.stream
      ? {
          ticks: Array.from({ length: usable }, (_, i) => i),
          anchors: { t1: 0, t2: 0, t3: 0, t4: 0, t5: 0 },
          blockTicks: usable,
          gapTicks: 0,
          total: usable,
          kGap: 1,
          maxGap: 0,
        }
      : buildSampleTicks(usable, t1Mask, t2Mask, t3Mask, t4Mask, args.events, args.kGap)
    const samples = plan.ticks
    // 跨度不变量自检：补样开着的时候，最长未采样段不允许超过 K（K 被预算放大后亦然）。
    if (plan.kGap > 0 && plan.maxGap > plan.kGap) {
      throw new Error(`game ${game}: max unsampled run ${plan.maxGap} > kGap ${plan.kGap}`)
    }
    const sampleSet = new Set(samples)

    // ---- 第二遍：确定性重放 + 在采样 tick 编码 obs ----
    const { world, sim, input } = openReplay(replay)
    const encoder = new ObsEncoder()
    const n = samples.length
    const obsOut = new Uint8Array(n * OBS_CHANNELS * BOARD * BOARD)
    const scalarsOut = new Float32Array(n * SCALAR_DIM)
    const entitiesOut = new Float32Array(n * ENTITY_TOKENS * ENTITY_FEAT_DIM)
    const entityMaskOut = new Uint8Array(n * ENTITY_TOKENS)
    const shootHitOut = new Uint8Array(n)
    const shootSlotOut = new Uint8Array(n).fill(255)
    const shootInterceptOut = new Uint16Array(n * 4).fill(EMPTY_CELL)
    const shootInflightOut = new Uint8Array(n)
    const shootSpawnOut = new Uint8Array(n)
    const actionOut = new Uint8Array(n * 3)
    // 上一拍动作：S3′ 的 copy(prev)+switch 分解与「复制基线」评估都要它。
    // 逐 tick 真值（不是「上一条样本」——事件采样下样本不连续）。
    const prevActionOut = new Uint8Array(n * 3)
    const tickOut = new Uint16Array(n)
    const goalTypeOut = new Uint8Array(n * GOAL_SLOTS)
    const goalKindOut = new Uint8Array(n * GOAL_SLOTS)
    const goalCellOut = new Uint16Array(n * GOAL_SLOTS).fill(EMPTY_CELL)
    const goalSlotOut = new Uint8Array(n * GOAL_SLOTS).fill(255)
    const goalValidOut = new Uint8Array(n * GOAL_SLOTS)
    const goalRemainOut = new Uint8Array(n * GOAL_SLOTS)
    const goalFeatOut = new Float32Array(n * GOAL_SLOTS * GOAL_FEAT_DIM)
    const evT1Out = new Uint8Array(n)
    const evT2Out = new Uint8Array(n)
    const evT3Out = new Uint16Array(n)
    const evT4Out = new Uint8Array(n)
    const evT5Out = new Uint8Array(n)
    const fireEventOut = new Uint8Array(n)
    let k = 0
    let t = 0
    while (!input.isFinished && t < replay.totalTicks + 10) {
      if (sampleSet.has(t)) {
        encoder.encode(world)
        obsOut.set(encoder.obs, k * OBS_CHANNELS * BOARD * BOARD)
        scalarsOut.set(encoder.scalars, k * SCALAR_DIM)
        entitiesOut.set(encoder.entities, k * ENTITY_TOKENS * ENTITY_FEAT_DIM)
        entityMaskOut.set(encoder.entityMask, k * ENTITY_TOKENS)
        // ---- SHOOT/HUNT 目标：敌人实体槽 + 规则拦截点（写给目标头对账/解码）----
        const lt = gameLabels[t]
        let shootLabel: LabelItem | undefined
        if (lt) {
          for (const l of lt.labels) {
            if (l.type === SHOOT_TYPE) {
              shootLabel = l
              break
            }
          }
          if (!shootLabel) {
            for (const l of lt.labels) {
              if (l.type === HUNT_TYPE) {
                shootLabel = l
                break
              }
            }
          }
        }
        const targetEnemyId = Number(shootLabel?.meta?.targetEnemyId ?? -1)
        shootHitOut[k] = shootLabel?.meta?.hitEnemy === true ? 1 : 0
        // 开火帧：标签 meta 的目标子弹 spawnTick 正好等于当前 sample 拍。
        shootSpawnOut[k] = Number(shootLabel?.meta?.spawnTick ?? -1) === t ? 1 : 0
        const origin = shotOrigin(world)
        if (origin) {
          shootInflightOut[k] = origin.fromBullet ? 1 : 0
          const slots = enemySlots(world, origin.px, origin.py)
          if (targetEnemyId > 0) {
            const slot = slots.findIndex((e) => e.id === targetEnemyId)
            if (slot >= 0) shootSlotOut[k] = slot
          }
          const path = bulletPath(world, origin)
          for (let i = 0; i < slots.length; i++) {
            const cell = decodeCell(origin, slots[i], path)
            if (cell) shootInterceptOut[k * 4 + i] = cell.row * GRID + cell.col
          }
        }
        // ---- 动作标签：直接抄干跑算好的三元组（= T1/T5 锚点的同一份真值）----
        // `hold` 由「前脸能不能走」决定，不是「按没按方向键」：顶墙/凿墙那一拍
        // 人类按着方向但车不动，`restrictAdvanceMask` 在推理时会禁掉 hold=0，
        // 所以标签必须是 hold=1，否则训练目标指向一个永远发不出来的动作。
        actionOut[k * 3] = timeline.act.move4[t] ?? 0
        actionOut[k * 3 + 1] = timeline.act.fire[t] ?? 0
        actionOut[k * 3 + 2] = timeline.act.hold[t] ?? 0
        // 上一拍动作（t=0 无上一拍 ⇒ 0/0/0，与「上一条样本」无关）。
        if (t > 0) {
          prevActionOut[k * 3] = timeline.act.move4[t - 1] ?? 0
          prevActionOut[k * 3 + 1] = timeline.act.fire[t - 1] ?? 0
          prevActionOut[k * 3 + 2] = timeline.act.hold[t - 1] ?? 0
        }
        tickOut[k] = t
        // ---- 外部 goal token：10 拍边界取标签，逐拍持有；与 action 同拍对齐。----
        const pNow = world.player
        const goalTick = t - (t % 10)
        const gt = pNow
          ? buildGoalTokens(
              gameLabels[goalTick]?.labels ?? gameLabels[t]?.labels,
              t,
              {
                col: Math.floor((pNow.x + pNow.w / 2) / CELL),
                row: Math.floor((pNow.y + pNow.h / 2) / CELL),
              },
              (c0, r0, c1, r1) => goalLos(world, c0, r0, c1, r1),
              shootSlotOut[k] ?? 255,
            )
          : [emptyGoalToken(), emptyGoalToken(), emptyGoalToken(), emptyGoalToken()]
        for (let s = 0; s < GOAL_SLOTS; s++) {
          const tok = gt[s]!
          const o = k * GOAL_SLOTS + s
          goalTypeOut[o] = tok.type
          goalKindOut[o] = tok.kind
          goalCellOut[o] = tok.valid ? tok.cell : EMPTY_CELL
          goalSlotOut[o] = tok.slot
          goalValidOut[o] = tok.valid
          goalRemainOut[o] = tok.remaining
          const f = o * GOAL_FEAT_DIM
          goalFeatOut[f + 0] = tok.dx / 25
          goalFeatOut[f + 1] = tok.dy / 25
          goalFeatOut[f + 2] = tok.dist / 25
          goalFeatOut[f + 3] = tok.slot < 4 ? tok.slot / 4 : -1
          goalFeatOut[f + 4] = tok.kind / 2
          goalFeatOut[f + 5] = tok.los
          goalFeatOut[f + 6] = tok.remaining / 10
          goalFeatOut[f + 7] = tok.valid
        }
        k++
      }
      sim.tick()
      input.advance()
      t++
      const st: string = world.state
      if (st === 'stageclear' || st === 'victory' || st === 'gameover') break
    }
    if (k !== n) {
      throw new Error(
        `game ${game}: captured ${k}/${n} samples (ticks=${ticks}, replayTicks=${replay.totalTicks})`,
      )
    }

    // ---- 标签（每 type 一个格）+ DEFEND 候选 ----
    const valid = new Uint8Array(n * 8)
    const cell = new Uint16Array(n * 8)
    const defendCount = new Uint8Array(n)
    const defendCell = new Uint16Array(n * DEFEND_K).fill(EMPTY_CELL)
    for (let j = 0; j < n; j++) {
      const lt = gameLabels[samples[j]]
      if (!lt) continue
      for (const l of lt.labels) {
        if (l.type < 1 || l.type > 7) continue
        valid[j * 8 + l.type] = 1
        cell[j * 8 + l.type] = l.targetRow * GRID + l.targetCol
      }
      if (lt.defendCandidates && lt.defendCandidates.length > 0) {
        const kk = Math.min(DEFEND_K, lt.defendCandidates.length)
        defendCount[j] = kk
        for (let q = 0; q < kk; q++) defendCell[j * DEFEND_K + q] = lt.defendCandidates[q]
      }
    }

    // ---- 事件锚点标记：按 sample 的 tick 索引回填（掩码长度 = ticks）----
    let fireEvents = 0
    let copyOk = 0
    for (let j = 0; j < n; j++) {
      const t = samples[j]
      evT1Out[j] = t1Mask[t] ?? 0
      evT2Out[j] = t2Mask[t] ?? 0
      evT3Out[j] = t3Mask[t] ?? 0
      evT4Out[j] = t4Mask[t] ?? 0
      evT5Out[j] = t5Mask[t] ?? 0
      fireEventOut[j] = timeline.fireEvent[t] ?? 0
      if (fireEventOut[j]) fireEvents++
      if (evT5Out[j]) copyOk++
    }

    writeNpy(
      `${args.out}/obs/game${String(game).padStart(2, '0')}.npy`,
      obsOut,
      [n, OBS_CHANNELS, BOARD, BOARD],
      'u1',
    )
    writeNpy(
      `${args.out}/scalars/game${String(game).padStart(2, '0')}.npy`,
      scalarsOut,
      [n, SCALAR_DIM],
      'f4',
    )
    writeNpy(`${args.out}/action/game${String(game).padStart(2, '0')}.npy`, actionOut, [n, 3], 'u1')
    writeNpy(
      `${args.out}/prev_action/game${String(game).padStart(2, '0')}.npy`,
      prevActionOut,
      [n, 3],
      'u1',
    )
    writeNpy(`${args.out}/tick/game${String(game).padStart(2, '0')}.npy`, tickOut, [n], 'u2')
    const gameTag = (sub: string) => `${args.out}/${sub}/game${String(game).padStart(2, '0')}.npy`
    writeNpy(gameTag('goal_type'), goalTypeOut, [n, GOAL_SLOTS], 'u1')
    writeNpy(gameTag('goal_kind'), goalKindOut, [n, GOAL_SLOTS], 'u1')
    writeNpy(gameTag('goal_cell'), goalCellOut, [n, GOAL_SLOTS], 'u2')
    writeNpy(gameTag('goal_slot'), goalSlotOut, [n, GOAL_SLOTS], 'u1')
    writeNpy(gameTag('goal_valid'), goalValidOut, [n, GOAL_SLOTS], 'u1')
    writeNpy(gameTag('goal_remaining'), goalRemainOut, [n, GOAL_SLOTS], 'u1')
    writeNpy(gameTag('goal_feat'), goalFeatOut, [n, GOAL_SLOTS, GOAL_FEAT_DIM], 'f4')
    writeNpy(gameTag('ev_t1'), evT1Out, [n], 'u1')
    writeNpy(gameTag('ev_t2'), evT2Out, [n], 'u1')
    writeNpy(gameTag('ev_t3'), evT3Out, [n], 'u2')
    writeNpy(gameTag('ev_t4'), evT4Out, [n], 'u1')
    writeNpy(gameTag('ev_t5'), evT5Out, [n], 'u1')
    writeNpy(gameTag('fire_event'), fireEventOut, [n], 'u1')
    writeNpy(
      `${args.out}/label_valid/game${String(game).padStart(2, '0')}.npy`,
      valid,
      [n, 8],
      'u1',
    )
    writeNpy(`${args.out}/label_cell/game${String(game).padStart(2, '0')}.npy`, cell, [n, 8], 'u2')
    writeNpy(
      `${args.out}/defend_count/game${String(game).padStart(2, '0')}.npy`,
      defendCount,
      [n],
      'u1',
    )
    writeNpy(
      `${args.out}/defend_cell/game${String(game).padStart(2, '0')}.npy`,
      defendCell,
      [n, DEFEND_K],
      'u2',
    )
    writeNpy(
      `${args.out}/entities/game${String(game).padStart(2, '0')}.npy`,
      entitiesOut,
      [n, ENTITY_TOKENS, ENTITY_FEAT_DIM],
      'f4',
    )
    writeNpy(
      `${args.out}/entity_mask/game${String(game).padStart(2, '0')}.npy`,
      entityMaskOut,
      [n, ENTITY_TOKENS],
      'u1',
    )
    writeNpy(
      `${args.out}/shoot_hit/game${String(game).padStart(2, '0')}.npy`,
      shootHitOut,
      [n],
      'u1',
    )
    writeNpy(
      `${args.out}/shoot_slot/game${String(game).padStart(2, '0')}.npy`,
      shootSlotOut,
      [n],
      'u1',
    )
    writeNpy(
      `${args.out}/shoot_intercept/game${String(game).padStart(2, '0')}.npy`,
      shootInterceptOut,
      [n, 4],
      'u2',
    )
    writeNpy(
      `${args.out}/shoot_inflight/game${String(game).padStart(2, '0')}.npy`,
      shootInflightOut,
      [n],
      'u1',
    )
    writeNpy(
      `${args.out}/shoot_spawn/game${String(game).padStart(2, '0')}.npy`,
      shootSpawnOut,
      [n],
      'u1',
    )
    writeFileSync(
      `${args.out}/meta/game${String(game).padStart(2, '0')}.json`,
      JSON.stringify(
        {
          game,
          stage: meta.stage,
          seed: replay.seed,
          ticks,
          usableTicks: usable,
          samples: n,
          defendSamples: defendCount.reduce((a, b) => a + (b > 0 ? 1 : 0), 0),
          shootHitSamples: shootHitOut.reduce((a, b) => a + b, 0),
          anchors: plan.anchors,
          anchorBlockTicks: plan.blockTicks,
          gapTicks: plan.gapTicks,
          anchorShare: plan.total > 0 ? plan.blockTicks / plan.total : 0,
          kGap: plan.kGap,
          maxGap: plan.maxGap,
          fireEvents,
          copyOkSamples: copyOk,
        },
        null,
        2,
      ),
    )
    shards.push({ game, stage: meta.stage, ticks, samples: n, seed: replay.seed })
    total += n
    totalFireEvents += fireEvents
    totalCopyOk += copyOk
    for (const layer of EV_LAYERS) anchorTotals[layer] += plan.anchors[layer]
    console.log(
      `game ${game}: stage=${meta.stage} ticks=${ticks} samples=${n} anchor=${plan.blockTicks}` +
        ` (${(plan.total > 0 ? (100 * plan.blockTicks) / plan.total : 0).toFixed(1)}%)` +
        ` gap=${plan.gapTicks} k=${plan.kGap} maxGap=${plan.maxGap} fire=${fireEvents}`,
    )
  }

  const manifest = {
    exporter: 'export-goal-corpus-v2',
    labelVersion: LABEL_VERSION,
    source: args.file,
    labels: labelsPath,
    strategy: args.stream
      ? 'every tick (K=1 stream); goal tokens held from 10-tick decision boundaries'
      : 'event anchors (single tick, no dilation) + uniform K-gap fill between anchors (T1 action / T2 engine / T3 world / T4 goal); no global decision grid',
    samplingRule: {
      rule: 'anchor ticks = enabled-layer anchors, sampled as-is (dilation 0); each uncovered run of T ticks gets floor(T/K) samples uniformly spaced (spacing <= K); head and tail count as runs',
      dilation: ANCHOR_DILATE,
      t4AnchorMask: 'goal_sig|shoot_spawn (defend_cand is recorded per-tick but never an anchor)',
      kGap: args.kGap,
      kGapWhy:
        '12 ticks = turnCooldownMs 200ms => every input-lockout window is sampled at least once',
      maxSamplesPerGame: MAX_SAMPLES_PER_GAME,
      budget:
        'if blockTicks + gapTicks > maxSamplesPerGame, K doubles until it fits; anchor blocks are never thinned',
      invariant: 'max unsampled run <= effective K (asserted per game)',
      note: '膨胀归零：边界是软的（人按计划出手，早几拍晚几拍都算对），邻拍标签不是对/错对照（§256）；旧 10 拍网格已移除（§255）',
    },
    events: [...args.events].sort() as EvLayer[],
    anchorTotals,
    fireEvents: totalFireEvents,
    copyOkSamples: totalCopyOk,
    eventFormat: [
      'ev_t1[n] u1: 1 move-change(dir→other dir), 2 fire-on, 4 fire-off, 8 hold-on(dir→none), 16 hold-off(none→dir), 32 composite(>=2 changes same tick), 64 item-press(guard/frenzy); hold = direction===null (v6 semantics, NOT InputFrame.hold)',
      'ev_t2[n] u1: 1 player-bullet-actually-spawned, 2 hurt(player_hit/damage), 4 life-lost, 8 shield-on, 16 shield-off, 32 star-change',
      'ev_t3[n] u2: 1 enemy-spawn, 4 powerup-spawn, 8 powerup-life-tier(5000ms buckets), 16 powerup-gone, 32 terrain-broken, 64 base-destroyed, 128 emp-on, 256 emp-off, 512 freeze-on, 1024 freeze-off, 2048 enemy-dead, 4096 enemy-hit (bit 2 retired: enemy-shot ignored entirely)',
      'ev_t4[n] u1: 1 goal-sig-change(types+cells, excludes DEFEND candidates), 2 defend-candidate-change, 4 shoot-target-bullet-spawn-tick',
      'ev_t5[n] u1: 1 = T2/T3 event happened but this tick action equals previous tick (copy is correct)',
      'fire_event[n] u1: 1 = engine spawned a player bullet this tick (all human fire events, hit or not)',
    ].join(' + '),
    stream: args.stream,
    goalStride: 10,
    goalPriority: 'DEFEND,SHOOT,HUNT,CARVE,PICKUP,NAVIGATE,FREEZE',
    goalFormat:
      'goal_type[n,4] u1 (v2 type 1..7; 0 empty) + goal_kind[n,4] u1 (0 none,1 cell,2 entity) + goal_cell[n,4] u2 (row*26+col; 65535 empty) + goal_slot[n,4] u1 (0..3 or 255) + goal_valid[n,4] u1 + goal_remaining[n,4] u1 (1..10) + goal_feat[n,4,8] f4 = [dx/25, dy/25, dist/25, slot/4 or -1, kind/2, los, remaining/10, valid]',
    games: shards.length,
    samples: total,
    obsShape: [total, OBS_CHANNELS, BOARD, BOARD],
    labelFormat:
      'label_valid[8]/label_cell[8]; index 1..7 = PICKUP/NAVIGATE/DEFEND/FREEZE/CARVE/SHOOT/HUNT',
    defendCandidateFormat: `defend_count[n] u1 + defend_cell[n,${DEFEND_K}] u2 (row*${GRID}+col, pad ${EMPTY_CELL}); hit if prediction equals ANY candidate`,
    entityFormat: `entities[n,${ENTITY_TOKENS},${ENTITY_FEAT_DIM}] f4 + entity_mask[n,${ENTITY_TOKENS}] u1 (obs-encoder P′-5 schema; enemy slots 1..4)`,
    shootTargetFormat:
      'shoot_hit[n] u1 (label meta hitEnemy) + shoot_slot[n] u1 (0..3 enemy slot, 255 none) + shoot_intercept[n,4] u2 (per-slot decode cell: collision cell if hit else closest-approach path cell; 65535 none) + shoot_inflight[n] u1 (1 = origin is an in-flight player bullet) + shoot_spawn[n] u1 (1 = this sample tick is the target bullet spawn tick; SHOOT/HUNT target supervision/eval only here)',
    actionFormat: 'action[3] = [move4, fire3, hold] u1 (v6 semantics)',
    shards,
  }
  writeFileSync(`${args.out}/manifest.json`, JSON.stringify(manifest, null, 2))
  console.log(
    JSON.stringify(
      {
        games: shards.length,
        samples: total,
        events: [...args.events].sort(),
        anchors: anchorTotals,
        fireEvents: totalFireEvents,
        copyOkSamples: totalCopyOk,
      },
      null,
      2,
    ),
  )
}

if (import.meta.main) main()

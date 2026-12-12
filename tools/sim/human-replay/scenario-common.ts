/**
 * scenario-common.ts — 单目标场景目录的共享契约（catalog / runner / 打磨循环共用）。
 *
 * 一个场景 = 一拍人类世界快照 + 一个目标集 + 一个成功判据 + 人类预算。
 * 目录按 `<class>/<tier>/` 分档，档位只由「场景难度」决定（距离 / 敌数 / 提前量 / 墙数），
 * 便于从易到难逐个打磨执行器（用户 2026-12-10 口径）。
 *
 * 快照是 `WorldSnapshot`（`src/snapshot/types.ts`，纯 JSON 数据）的 gzip；不含 presentation。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CELL } from '../../../src/constants'
import { World } from '../../../src/game/World'
import { STAGES } from '../../../src/config/stages'
import { DIFFICULTIES } from '../../../src/config/difficulty'
import { DEFAULT_RULES, RULES } from '../../../src/config/rules'
import { restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { WorldSnapshot } from '../../../src/snapshot/types'
import type { Tank } from '../../../src/types'
import {
  GOAL_CARVE,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
} from '../../../src/nn/goal-controller'

export const SCENARIO_VERSION = 1

export type ScenarioClass = 'pickup' | 'hunt' | 'hunt1' | 'shoot' | 'navigate' | 'carve'

export const SCENARIO_CLASSES: readonly ScenarioClass[] = [
  'pickup',
  'hunt',
  'hunt1',
  'shoot',
  'navigate',
  'carve',
]

/** 目标 token 的可序列化子集（`GoalTokenLike` 去掉运行时字段）。 */
export interface ScenarioGoal {
  type: number
  targetKind?: number
  cell?: number
  matchKey?: number
  slot?: number
}

export type ScenarioSuccess =
  | { kind: 'cell'; cell: number }
  | { kind: 'pickup'; powerUpId: number }
  /** 打中**指定**敌人（旧口径，只从人类命中的射击里取片段）。 */
  | { kind: 'enemy_hit'; enemyId: number }
  /** 打中**任意**敌人（2026-12-10：shoot 片段扩展到人类打空的场景后用这个）。 */
  | { kind: 'hit_any' }
  /** shoot 长片段（站定开枪到离开位置）：判据是**命中数 / 命中率**，不是布尔完成。 */
  | { kind: 'episode' }
  | { kind: 'clear'; enemyIds: number[] }
  /** 单目标猎杀（hunt1）：只要求**指定那一辆**死亡；其余敌车是环境，不算任务目标。 */
  | { kind: 'kill'; enemyIds: number[] }
  | { kind: 'carve'; cells: number[] }

export interface ScenarioMeta {
  id: string
  cls: ScenarioClass
  tier: string
  game: number
  stage: number
  /** 快照拍（该拍 `sim.tick()` 之后的世界）。执行器从下一拍开始接管。 */
  startTick: number
  /** 人类从 startTick 到完成用掉的拍数（执行器预算）。 */
  budget: number
  /** 人类完成拍（诊断/对照用）。 */
  humanEndTick: number
  goals: ScenarioGoal[]
  success: ScenarioSuccess
  /** 人类逐拍位置（25×25 格，每 4 拍一个），用于对照成败轨迹。 */
  humanPath: number[]
  /** shoot 类：人类自己这一枪在同一个窗口内有没有打中（对比基线，不是判据）。 */
  humanHit?: boolean
  /** shoot 长片段：快照拍 → 火线通了那一拍的偏移（判分窗口起点）。 */
  shootAt?: number
  /** shoot 长片段：人类在这段里开了几枪 / 击中几次（对比基线）。 */
  humanShots?: number
  humanHits?: number
  /** 其中狂暴宣泄弹幕（不吃 `nextFireInterval`）的枪数。 */
  humanFrenzy?: number
  /** 其中射线先遇到敌人的瞄准枪；以及它们命中的次数。 */
  humanAimed?: number
  humanAimedHits?: number
  note?: string
}

export interface ScenarioFile {
  version: number
  meta: ScenarioMeta
  world: WorldSnapshot
}

export const GOAL_BY_CLASS: Record<ScenarioClass, number> = {
  pickup: GOAL_PICKUP,
  hunt: GOAL_HUNT,
  hunt1: GOAL_HUNT,
  shoot: GOAL_SHOOT,
  navigate: GOAL_NAVIGATE,
  carve: GOAL_CARVE,
}

/** 像素坐标 → 26×26 中心格。 */
export function cell26Of(x: number, y: number, w = 0, h = 0): number {
  const col = Math.floor((x + w / 2) / CELL)
  const row = Math.floor((y + h / 2) / CELL)
  return row * 26 + col
}

/** 25×25 顶点格（0..624）。 */
export function cell25Of(x: number, y: number, w = 0, h = 0): number {
  const col = Math.floor((x + w / 2) / CELL)
  const row = Math.floor((y + h / 2) / CELL)
  return row * 25 + col
}

export function footprint(cell: number, x: number, y: number): boolean {
  if (cell < 0) return false
  const gc = cell % 25
  const gr = (cell / 25) | 0
  const pc = (x / CELL) | 0
  const pr = (y / CELL) | 0
  return gc >= pc && gc <= pc + 1 && gr >= pr && gr <= pr + 1
}

export function aliveEnemies(world: World): Tank[] {
  const out: Tank[] = []
  for (const t of world.allTanks) {
    if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) out.push(t)
  }
  return out
}

/** 场景 → 全新 World（先按 stage 装入静态数据，再用快照覆盖全部玩法状态）。 */
export function worldFromScenario(file: ScenarioFile): World {
  const snap = file.world
  const world = new World()
  const key = snap.difficultyKey || 'classic'
  world.difficultyKey = key
  world.difficulty = DIFFICULTIES[key] ?? DIFFICULTIES['classic']!
  world.rules = RULES[key] ?? DEFAULT_RULES
  const stageIdx = snap.stageIndex ?? 0
  world.loadStageData(STAGES[stageIdx] ?? STAGES[0]!, stageIdx)
  restoreWorld(world, snap)
  world.state = 'playing'
  return world
}

export function scenarioPath(root: string, meta: ScenarioMeta): string {
  return join(root, meta.cls, meta.tier, `${meta.id}.json.gz`)
}

export function writeScenario(root: string, file: ScenarioFile): string {
  const path = scenarioPath(root, file.meta)
  mkdirSync(dirname(path), { recursive: true })
  const raw = new TextEncoder().encode(JSON.stringify(file))
  writeFileSync(path, Bun.gzipSync(raw))
  return path
}

export function readScenario(path: string): ScenarioFile {
  const raw = Bun.gunzipSync(new Uint8Array(readFileSync(path)))
  const obj = JSON.parse(new TextDecoder().decode(raw)) as ScenarioFile
  if (obj.version !== SCENARIO_VERSION) {
    throw new Error(`scenario ${path}: version ${obj.version} != ${SCENARIO_VERSION}`)
  }
  return obj
}

/** 成功判据的紧凑描述（报告/日志用）。 */
export function describeSuccess(s: ScenarioSuccess): string {
  switch (s.kind) {
    case 'cell':
      return `cell ${s.cell}`
    case 'pickup':
      return `item ${s.powerUpId}`
    case 'enemy_hit':
      return `hit enemy ${s.enemyId}`
    case 'hit_any':
      return 'hit any enemy'
    case 'episode':
      return 'shoot episode'
    case 'clear':
      return `clear ${s.enemyIds.join(',')}`
    case 'kill':
      return `kill ${s.enemyIds.join(',')}`
    case 'carve':
      return `carve ${s.cells.join(',')}`
  }
}

/**
 * 一发子弹的归类（2026-12-10 用户口径）：**打砖算 carve，火线通了打到敌人才算 shoot**。
 * 从子弹出生点沿 dir 走，**只有先撞砖才算 carve**；先撞敌车也好、打到钢/水/基地或飞出边界也好，
 * 都是 shoot（shoot 不要求命中，用户 2026-12-10 口径：主要看站定，允许 ≤半格的微小位移）。
 *
 * 两侧（人类录像与执行器 rollout）都用这同一个函数分类，保证「开枪数」同口径。
 */
/**
 * 这一枪的射线上，砖/边界之前有没有敌车（= 真的瞄了一辆车，而不是打向空地/钢/基地）。
 * 与 `classifyShot` 同一扫描口径；用于把 shoot 枪拆成「瞄准枪」与「空放枪」。
 */
export function rayHitsEnemy(
  world: World,
  bx: number,
  by: number,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  let x = bx
  let y = by
  const step = 4
  for (let i = 0; i < 26 * (CELL / step); i++) {
    x += dvx * step
    y += dvy * step
    if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) return false
    for (const t of world.allTanks) {
      if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
      if (x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + t.h) return true
    }
    if (world.tileMap.grid[Math.floor(y / CELL)]![Math.floor(x / CELL)] === 'brick') return false
  }
  return false
}

export function classifyShot(
  world: World,
  bx: number,
  by: number,
  dir: 'up' | 'down' | 'left' | 'right',
): 'shoot' | 'carve' {
  const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  let x = bx
  let y = by
  const step = 4
  for (let i = 0; i < 26 * (CELL / step); i++) {
    x += dvx * step
    y += dvy * step
    if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) return 'shoot'
    for (const t of world.allTanks) {
      if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
      if (x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + t.h) return 'shoot'
    }
    const tile = world.tileMap.grid[Math.floor(y / CELL)]![Math.floor(x / CELL)]!
    if (tile === 'brick') return 'carve'
    // 钢/水/基地不是砖：打到它们也是一次 shoot（shoot 不要求命中，只看站定开枪）。
    void tile
  }
  return 'shoot'
}

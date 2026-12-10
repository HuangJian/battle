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
import { CELL } from '../../src/constants'
import { World } from '../../src/game/World'
import { STAGES } from '../../src/config/stages'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { DEFAULT_RULES, RULES } from '../../src/config/rules'
import { restoreWorld } from '../../src/snapshot/WorldSerializer'
import type { WorldSnapshot } from '../../src/snapshot/types'
import type { Tank } from '../../src/types'
import {
  GOAL_CARVE,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
} from '../../src/nn/goal-controller'

export const SCENARIO_VERSION = 1

export type ScenarioClass = 'pickup' | 'hunt' | 'shoot' | 'navigate' | 'carve'

export const SCENARIO_CLASSES: readonly ScenarioClass[] = [
  'pickup',
  'hunt',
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
  | { kind: 'enemy_hit'; enemyId: number }
  | { kind: 'clear'; enemyIds: number[] }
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
    case 'clear':
      return `clear ${s.enemyIds.join(',')}`
    case 'carve':
      return `carve ${s.cells.join(',')}`
  }
}

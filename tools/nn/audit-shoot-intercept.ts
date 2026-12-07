/**
 * audit-intercept.ts — 规则拦截器 vs 标签命中目标对账。
 *
 * 输入：export-goal-labels-v2.ts --dump-bullets 产出的 bullets.ndjson。
 * 规则：子弹出生帧，用「子弹速度 + 敌人当前速度/朝向」做匀速直线扫掠 AABB，
 *       取最早碰撞敌人，预测碰撞时的敌人格；与实际标签命中敌人格对账。
 * 基线：同一扫掠但敌人静止（= 瞄当前位置）。
 *
 * 用法：bun tools/nn/audit-shoot-intercept.ts [tmp/goal-labels-v2/bullets.ndjson]
 *   bullets.ndjson 由 `export-goal-labels-v2.ts --dump-bullets` 生成。
 */
import { readFileSync } from 'node:fs'

const CELL = 16

interface Enemy {
  id: number
  kind: string
  x: number
  y: number
  w: number
  h: number
  speed: number
  dir: string
}

interface Cell {
  col: number
  row: number
}

interface BulletRecord {
  game: number
  stage: number
  id: number
  spawnTick: number
  dir: string
  x: number
  y: number
  w: number
  h: number
  speed: number
  endTick: number
  wallBreak: boolean
  wallShot: boolean
  hitEnemy: Cell | null
  hitEnemyId: number | null
  target: Cell | null
  cells: Array<{ tick: number; cell: Cell }>
  enemies: Enemy[]
}

const DIRV: Record<string, { x: number; y: number }> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
}

function axisInterval(r0: number, size: number, v: number): [number, number] | null {
  if (v === 0) return r0 >= 0 && r0 <= size ? [-Infinity, Infinity] : null
  const t1 = (0 - r0) / v
  const t2 = (size - r0) / v
  return [Math.min(t1, t2), Math.max(t1, t2)]
}

/** 返回最早碰撞时间（tick，可为小数）；无碰撞返回 null。 */
function sweep(b: BulletRecord, e: Enemy, enemyMoves: boolean): number | null {
  const bv = DIRV[b.dir]
  const ev = enemyMoves ? DIRV[e.dir] : { x: 0, y: 0 }
  if (!bv || !ev) return null
  const bx = b.x + b.w / 2
  const by = b.y + b.h / 2
  // Minkowski：子弹 AABB vs 敌人 AABB ⇒ 点 vs 放大后的敌人盒。
  const minX = e.x - b.w / 2
  const maxX = e.x + e.w + b.w / 2
  const minY = e.y - b.h / 2
  const maxY = e.y + e.h + b.h / 2
  const vx = bv.x * b.speed - ev.x * e.speed
  const vy = bv.y * b.speed - ev.y * e.speed
  const ix = axisInterval(bx - minX, maxX - minX, vx)
  const iy = axisInterval(by - minY, maxY - minY, vy)
  if (!ix || !iy) return null
  const enter = Math.max(ix[0], iy[0], 0)
  const exit = Math.min(ix[1], iy[1])
  if (exit < enter) return null
  if (enter > 400) return null
  return enter
}

interface Prediction {
  cell: Cell
  id: number
  t: number
}

function predict(b: BulletRecord, enemyMoves: boolean): Prediction | null {
  let best: Enemy | null = null
  let bestT = Number.POSITIVE_INFINITY
  for (const e of b.enemies) {
    if (e.speed <= 0) continue
    const t = sweep(b, e, enemyMoves)
    if (t !== null && t < bestT) {
      bestT = t
      best = e
    }
  }
  if (!best) return null
  const ev = enemyMoves ? DIRV[best.dir] : { x: 0, y: 0 }
  const cx = best.x + best.w / 2 + ev.x * best.speed * bestT
  const cy = best.y + best.h / 2 + ev.y * best.speed * bestT
  return {
    cell: { col: Math.floor(cx / CELL), row: Math.floor(cy / CELL) },
    id: best.id,
    t: bestT,
  }
}

function dist(a: Cell, b: Cell): number {
  return Math.abs(a.col - b.col) + Math.abs(a.row - b.row)
}

interface FallbackPred {
  cell: Cell
  d: number
}

/**
 * 未命中的回退目标：从出生帧把敌人按当前朝向/速度直线外推，逐拍找
 * “子弹路径格 ↔ 任一敌人”的最近距离，取距离最小的那个子弹格。
 */
function fallbackTarget(b: BulletRecord, enemyMoves: boolean): FallbackPred | null {
  let bestD = Number.POSITIVE_INFINITY
  let bestCell: Cell | null = null
  for (const rec of b.cells) {
    const dt = rec.tick - b.spawnTick
    for (const e of b.enemies) {
      const ev = enemyMoves ? DIRV[e.dir] : { x: 0, y: 0 }
      if (!ev) continue
      const cx = e.x + e.w / 2 + ev.x * e.speed * dt
      const cy = e.y + e.h / 2 + ev.y * e.speed * dt
      const ec = { col: Math.floor(cx / CELL), row: Math.floor(cy / CELL) }
      const d = dist(rec.cell, ec)
      if (d < bestD) {
        bestD = d
        bestCell = rec.cell
      }
    }
  }
  return bestCell ? { cell: bestCell, d: bestD } : null
}

function main(): void {
  const path = process.argv[2] ?? 'tmp/goal-labels-v2/bullets.ndjson'
  const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/)
  const recs: BulletRecord[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    recs.push(JSON.parse(line) as BulletRecord)
  }
  const nonWall = recs.filter((r) => !r.wallBreak && !r.wallShot && r.speed > 0 && r.endTick >= 0)
  const actualHit = nonWall.filter((r) => r.hitEnemy !== null)

  const summarize = (rows: BulletRecord[], label: string, hasActual: boolean) => {
    let moveHit = 0
    let moveNear1 = 0
    let moveId = 0
    let staticHit = 0
    let staticNear1 = 0
    let staticId = 0
    let predAny = 0
    let distMoveSum = 0
    let distStaticSum = 0
    let tSum = 0
    for (const r of rows) {
      const pm = predict(r, true)
      const ps = predict(r, false)
      if (pm) {
        predAny++
        tSum += pm.t
      }
      if (!hasActual) continue
      const tr = r.hitEnemy as Cell
      if (pm) {
        const d = dist(pm.cell, tr)
        distMoveSum += d
        if (d === 0) moveHit++
        if (d <= 1) moveNear1++
        if (pm.id === r.hitEnemyId) moveId++
      }
      if (ps) {
        const d = dist(ps.cell, tr)
        distStaticSum += d
        if (d === 0) staticHit++
        if (d <= 1) staticNear1++
        if (ps.id === r.hitEnemyId) staticId++
      }
    }
    const n = rows.length
    if (!hasActual) {
      console.log(JSON.stringify({ label, n, predAny: predAny / Math.max(1, n) }, null, 2))
      return
    }
    console.log(
      JSON.stringify(
        {
          label,
          n,
          predAny: predAny / Math.max(1, n),
          movingExact: moveHit / Math.max(1, n),
          movingNear1: moveNear1 / Math.max(1, n),
          movingId: moveId / Math.max(1, n),
          movingDistMean: distMoveSum / Math.max(1, n),
          staticExact: staticHit / Math.max(1, n),
          staticNear1: staticNear1 / Math.max(1, n),
          staticId: staticId / Math.max(1, n),
          staticDistMean: distStaticSum / Math.max(1, n),
          meanHitTick: tSum / Math.max(1, predAny),
        },
        null,
        2,
      ),
    )
  }

  console.log(
    JSON.stringify(
      {
        allBullets: recs.length,
        nonWall: nonWall.length,
        actualHit: actualHit.length,
        actualHitRate: actualHit.length / Math.max(1, nonWall.length),
        actualMiss: nonWall.length - actualHit.length,
      },
      null,
      2,
    ),
  )
  summarize(actualHit, 'actualHit', true)
  summarize(
    nonWall.filter((r) => r.hitEnemy === null),
    'actualMiss',
    false,
  )

  // 未命中回退目标：含打墙不破的炮弹（HUNT 也收），不含拆墙炮弹。
  const missRows = recs.filter(
    (r) => !r.wallBreak && r.speed > 0 && r.endTick >= 0 && r.hitEnemy === null,
  )
  for (const [label, moves] of [
    ['missFallback', true],
    ['missFallbackStatic', false],
  ] as const) {
    let anyPred = 0
    let n = 0
    let exact = 0
    let near1 = 0
    let dsum = 0
    for (const r of missRows) {
      const fb = fallbackTarget(r, moves)
      if (!fb) continue
      anyPred++
      if (!r.target) continue
      n++
      const d = dist(fb.cell, r.target)
      if (d === 0) exact++
      if (d <= 1) near1++
      dsum += d
    }
    console.log(
      JSON.stringify(
        {
          label,
          rows: missRows.length,
          predAny: anyPred / Math.max(1, missRows.length),
          compared: n,
          exact: exact / Math.max(1, n),
          near1: near1 / Math.max(1, n),
          dist: dsum / Math.max(1, n),
        },
        null,
        2,
      ),
    )
  }

  // 按命中敌人的 kind 拆分（看哪类敌人不好算）
  const byKind = new Map<string, BulletRecord[]>()
  for (const r of actualHit) {
    const e = r.enemies.find((x) => x.id === r.hitEnemyId)
    const k = e?.kind ?? 'unknown'
    let arr = byKind.get(k)
    if (!arr) {
      arr = []
      byKind.set(k, arr)
    }
    arr.push(r)
  }
  for (const [k, rows] of [...byKind.entries()].sort((a, b) => b[1].length - a[1].length)) {
    summarize(rows, `actualHit:${k}`, true)
  }
}

main()

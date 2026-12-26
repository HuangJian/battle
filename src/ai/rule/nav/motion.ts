/**
 * motion.ts — 贴墙/摆位/凿墙的微观动作（每拍只决定「这一步往哪挪、要不要开火」）。
 *
 * 这两个函数是 2026-12-08 与 2026-12-10 两次实测的产物，注释留了当时的局号与现象；
 * 它们要写 controller 的 `firing` / `replanTimer` / `stats.carves`，所以通过 `MotionIO` 传状态，
 * 而不是把整张世界复制一份。
 */
import { CELL } from '../../../constants'
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/pathfind'
import { baseInLine, fireFront, pixelStepBlocked, stepFreeAt, stepStatus } from '../core/grid'
import { isCarveableCell } from '../core/breakable'

/** `carvePlan` / `slideAlongWall` 需要读写的那一小撮状态（`GoalController` 直接当 io 传进来）。 */
export interface MotionIO {
  readonly world: World
  /** 本拍是否开火（函数会置 true）。 */
  firing: boolean
  /** 开火瞄准方向：凿砖枪同步写 dir，供执行器后置改向/停步门校验实际出膛方向，防止改朝旧朝向乱放。 */
  fireAimDir?: Direction | null
  /** 重规划倒计时（拍）；置 0 = 下一拍必须重算。 */
  replanTimer: number
  readonly stats: { carves: number }
  setMove(dir: Direction | null): void
}

/**
 * 前缘有砖：「打中线 / 横移一格 / 交给上层」三选一。
 *
 * 2026-12-13（x202 g18）：旧版假设「子弹只走中线那一列/行」（`cell.row + 1`），所以当砖在
 * 车身前缘的**另一格**时一律横移。但引擎子弹是 6px、从车身前缘射出（`by = y + h/2 - BULLET/2`），
 * 车停在 y=272 时子弹覆盖 row 17 **和** row 18 两行 ⇒ 那一发本来就能打掉砖。
 * 后果实测（g18）：判成「打不到」→ 横移 1px → 格坐标翻转 → 路径层换出反向首步 →
 * 两边互拉 200+ 拍、0 发（人类同段 3 杀）。这里在「决定横移」之前先问一句
 * `fireFront`：带内有砖就直接开火。
 *
 * `bandFire`：只给空间目标（PICKUP/NAVIGATE/DEFEND）开。HUNT/SHOOT 交火中用枪口冷却凿墙
 * 是负收益（整局面板 A/B：无差别开放会多丢基地）。
 *
 * 返回 true = 本拍已定（开火或横移），不要再按原方向移动。
 */
export function carvePlan(
  io: MotionIO,
  player: Tank,
  cell: Cell,
  dir: Direction,
  bandFire: boolean,
): boolean {
  const world = io.world
  const vertical = dir === 'up' || dir === 'down'
  const front = vertical ? (dir === 'down' ? cell.row + 2 : cell.row - 1) : 0
  const frontCol = vertical ? 0 : dir === 'right' ? cell.col + 2 : cell.col - 1
  // 2×2 的中线：竖走时是右列（col+1），横走时是下行（row+1）
  const centerCol = cell.col + 1
  const centerRow = cell.row + 1
  const brickA = vertical
    ? isCarveableCell(world, player, cell.col, front)
    : isCarveableCell(world, player, frontCol, cell.row)
  const brickB = vertical
    ? isCarveableCell(world, player, cell.col + 1, front)
    : isCarveableCell(world, player, frontCol, cell.row + 1)
  const centerBrick = vertical
    ? isCarveableCell(world, player, centerCol, front)
    : isCarveableCell(world, player, frontCol, centerRow)
  if (!brickA && !brickB) return false

  if (centerBrick) {
    if (baseInLine(world, player, dir)) return false // 中线是砖但会打到基地 ⇒ 交给上层判死
    io.setMove(dir)
    io.firing = true
    io.fireAimDir = dir
    io.stats.carves += 1
    return true
  }

  // 新增（2026-12-13）：中线没砖，但 6px 子弹带覆盖到了前缘那块砖 ⇒ 直接打。
  if (bandFire && bandCoversBrick(world, player, dir)) {
    if (baseInLine(world, player, dir)) return false
    io.setMove(dir)
    io.firing = true
    io.fireAimDir = dir
    io.stats.carves += 1
    return true
  }

  // 中线已空、另一列还是砖：横移一格，让中线覆盖那一列
  const target: Direction = vertical
    ? isCarveableCell(world, player, cell.col, front)
      ? 'left'
      : 'right'
    : isCarveableCell(world, player, frontCol, cell.row)
      ? 'up'
      : 'down'
  if (stepStatus(world, player, target) === 'free') {
    io.setMove(target)
    return true
  }
  // 横移不了（贴地图边/被挡）⇒ 朝另一列补一枪（子弹只清中线，仍会卡住，交看门狗）
  io.setMove(dir)
  io.firing = true
  io.fireAimDir = dir
  io.stats.carves += 1
  return true
}

/** 子弹带（6px）是否盖住了前缘那一线上的砖（`fireFront` 的像素口径）。 */
function bandCoversBrick(world: World, player: Tank, dir: Direction): boolean {
  const f = fireFront(player, dir)
  if (f.vertical) {
    for (let s = f.band0; s <= f.band1; s++) {
      if (isCarveableCell(world, player, s, f.front)) return true
    }
    return false
  }
  for (let s = f.band0; s <= f.band1; s++) {
    if (isCarveableCell(world, player, f.front, s)) return true
  }
  return false
}

/** 前面摆不下：沿墙滑一格（垂直于期望方向、且新足迹全空、且不远离目标）。 */
export function slideAlongWall(
  io: MotionIO,
  player: Tank,
  cell: Cell,
  dir: Direction,
  goal: Cell,
): boolean {
  const world = io.world
  const vertical = dir === 'up' || dir === 'down'
  const sides: Direction[] = vertical ? ['left', 'right'] : ['up', 'down']
  const baseDist = Math.abs(goal.col - cell.col) + Math.abs(goal.row - cell.row)
  // 0) 非对齐的 3 列/行足迹：枚举两个 2 列/行窗口，选**能放下直接步**的那个并移过去。
  //    不能用「朝目标」猜：g46-k05 目标在右，但向上要先把足迹收到 col6/7（向左），猜右会在
  //    x=111..124 之间振荡。这一步必须排在「nd 更近」之前——向右虽然离目标更近，却永远上不去。
  const c0 = Math.floor(player.x / CELL)
  const c1 = Math.floor((player.x + player.w - 1) / CELL)
  const r0 = Math.floor(player.y / CELL)
  const r1 = Math.floor((player.y + player.h - 1) / CELL)
  if (vertical && c1 - c0 >= 2) {
    for (const cx of [c0, c1 - 1]) {
      if (!stepFreeAt(world, player, cx * CELL, player.y, dir)) continue
      const s: Direction = cx * CELL < player.x ? 'left' : 'right'
      io.setMove(s)
      io.replanTimer = 0
      return true
    }
  }
  if (!vertical && r1 - r0 >= 2) {
    for (const ry of [r0, r1 - 1]) {
      if (!stepFreeAt(world, player, player.x, ry * CELL, dir)) continue
      const s: Direction = ry * CELL < player.y ? 'up' : 'down'
      io.setMove(s)
      io.replanTimer = 0
      return true
    }
  }
  for (const s of sides) {
    if (stepStatus(world, player, s) !== 'free') continue
    const dc = s === 'left' ? -1 : s === 'right' ? 1 : 0
    const dr = s === 'up' ? -1 : s === 'down' ? 1 : 0
    const nd = Math.abs(goal.col - (cell.col + dc)) + Math.abs(goal.row - (cell.row + dr))
    if (nd > baseDist) continue
    io.setMove(s)
    io.replanTimer = 0
    return true
  }
  // 对齐回退（2026-12-10 PICKUP 长距离盲区）：车身停在非 16px 对齐位置时，2×2 足迹横跨
  // 3 列，直接步会撞到第三列的水/墙（g46：x=110.9，向上第三列 col8 是水）；左右各一步
  // 其实都 free，但「横移不能离目标更远」把两条都拒了 ⇒ 原地到底。这里允许朝目标中线
  // 方向横移（哪怕暂时 +1 曼哈顿），走到对齐后直接步自然会 free；下一拍仍会重规划。
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const toward: Direction = vertical
    ? goal.col * CELL + CELL / 2 < pcx
      ? 'left'
      : 'right'
    : goal.row * CELL + CELL / 2 < pcy
      ? 'up'
      : 'down'
  const other: Direction = vertical
    ? toward === 'left'
      ? 'right'
      : 'left'
    : toward === 'up'
      ? 'down'
      : 'up'
  // 像素级对齐（2026-12-10 PICKUP 走廊盲区 g58）：整格探测会看到「3 行/列之外」的砖/水，
  // 但下一两个像素其实是空的；此时先朝目标中线微移，把 2×2 足迹收回 2 行/列再拐。
  // **toward 的像素探测必须排在 other 的整格探测之前**：g58 向左整格被 3 行外的水挡、
  // 向上整格被更上面的砖挡，但向上 2px 是空的；旧顺序先看到向下整格 free ⇒ 永远上下振荡
  // （实测 180 拍看门狗、702 拍预算耗尽）。
  if (stepStatus(world, player, toward) === 'free') {
    io.setMove(toward)
    io.replanTimer = 0
    return true
  }
  if (!pixelStepBlocked(world, player, toward)) {
    io.setMove(toward)
    io.replanTimer = 0
    return true
  }
  for (const s of [other]) {
    if (stepStatus(world, player, s) !== 'free' && pixelStepBlocked(world, player, s)) continue
    io.setMove(s)
    io.replanTimer = 0
    return true
  }
  return false
}

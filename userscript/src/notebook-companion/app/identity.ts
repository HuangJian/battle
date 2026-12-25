/**
 * identity.ts — 本标签页的稳定身份（页标签 / 写者身份）。
 *
 * 两份身份都住 `sessionStorage`：刷新后沿用、另一个页签必然不同。为什么必须稳定：
 *   · **页标签**是日志键/任务表分桶/归属阀的键（`bnc:tasks:<notebook>#<page>`），刷新换标签
 *     等于换一份日志；
 *   · **写者身份**是服务端租约的 fencing token（180s）：刷新换 writer 会被自己上一次的租约
 *     挡三分钟（面板报「另一个标签持有搬运权」）。
 *
 * 存储拿不到（第三方帧被禁）⇒ 退回「每次加载随机」：页面之间仍分得开，只是刷新会开新日志。
 * 这里不是玩法随机，允许 `crypto` 缺失时退 `Math.random`。
 */

export const PAGE_TAG_KEY = 'bnc:pageTag'
export const WRITER_KEY = 'bnc:writer'

/** 写者身份的角色前缀（与日志/op 的 role 同口径）。 */
export type WriterRole = 'host' | 'frame' | 'colab' | 'aistudio' | 'modelscope'

/** 4–6 位 a–z0–9；crypto 拿不到就退 Math.random。 */
export function randomTag(win: Window): string {
  const c = (win as unknown as { crypto?: { getRandomValues?: (a: Uint8Array) => void } }).crypto
  const buf = new Uint8Array(4)
  const n =
    typeof c?.getRandomValues === 'function'
      ? (c.getRandomValues(buf),
        ((buf[0]! << 24) | (buf[1]! << 16) | (buf[2]! << 8) | buf[3]!) >>> 0)
      : Math.floor(Math.random() * 0x1_0000_0000)
  return n.toString(36).slice(0, 6).padStart(4, '0')
}

/**
 * 本标签页的短标签（4–6 位 a–z0–9）：同一个 notebook 多开几个页签，各写各的日志。
 *
 * `sessionStorage` 在 iframe 里按**顶层标签页**分区 ⇒ 本页刷新后标签不变（接着写同一份
 * 日志），另一个页签必然拿到不同的值；存储拿不到就退成「每次加载随机」。
 */
export function pageTag(win: Window): string {
  try {
    const store = win.sessionStorage
    const saved = store.getItem(PAGE_TAG_KEY)
    if (saved && /^[a-z0-9]{4,8}$/.test(saved)) return saved
    const tag = randomTag(win)
    store.setItem(PAGE_TAG_KEY, tag)
    return tag
  } catch {
    return randomTag(win)
  }
}

/**
 * 写者身份：**必须跨刷新稳定**（服务端按 writer 的租约 fencing）。
 *
 * 存进 sessionStorage ⇒ 刷新沿用同一个 writer，第一笔就顺手续租；真另有页签时它有自己的
 * 标签与日志键，互不干扰。
 */
export function writerTag(win: Window, role: WriterRole): string {
  const key = `${WRITER_KEY}:${role}`
  const gen = (): string => `${role}-${randomTag(win)}`
  try {
    const store = win.sessionStorage
    const saved = store.getItem(key)
    if (saved && new RegExp(`^${role}-[a-z0-9]{4,8}$`).test(saved)) return saved
    const tag = gen()
    store.setItem(key, tag)
    return tag
  } catch {
    return gen()
  }
}

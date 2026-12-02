/**
 * title-name.ts — 只负责「把标签页标题钉成本 notebook 的名字」。
 *
 * 状态图标（🔥 / ⛔ / ⏰）走 ui/favicon.ts，不进标题；这里保留 Kaggle 多开分不出哪个是哪个的
 * 老解法：Kaggle 把标题写死成通用文案，每拍纠回名字。URL 记忆沿用旧版——页面自己给过名字就
 * 一直用它（保住原始大小写），SPA 换到别的 notebook（URL 变）才重新解析。
 */

/**
 * 剥掉旧版本残留的状态前缀（⛔ / ▶️ / ⏰ / 旧版 ⏹）：升级前开着的标签页标题里可能还留着，
 * 解析 notebook 名之前先清干净。
 */
export function stripStatusPrefix(title: string): string {
  return title.replace(/^(?:(?:⛔\uFE0F?|⏹\uFE0F?|▶\uFE0F?|⏰\uFE0F?)\s*)+/u, '')
}

export interface TitleNameSyncOptions {
  /**
   * 页面标题 + URL → 基础名。给了它就只在 URL 变化时解析一次：Kaggle 会覆写标题，缓存能保住
   * notebook 名的大小写，也免得名字在「页面名 / slug」间跳。不给就每拍跟随页面标题。
   */
  resolve?: (title: string, href: string) => string
}

/**
 * 每拍调用一次：把 `doc.title` 钉成解析出的名字；返回名字（空串 = 本页不归我们管，不动标题）。
 */
export function createTitleNameSync(
  doc: { title: string },
  getHref: () => string,
  options: TitleNameSyncOptions = {},
): () => string {
  let key: string | null = null
  let name = ''

  return () => {
    const href = getHref()
    if (options.resolve) {
      if (href !== key) {
        key = href
        name = options.resolve(doc.title, href)
      }
    } else {
      name = stripStatusPrefix(doc.title)
    }
    if (!name) return ''
    if (doc.title !== name) doc.title = name
    return name
  }
}

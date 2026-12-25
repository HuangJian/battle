/** kaggle/index.ts — Kaggle 站点门面：最终适配器 + 会话/解析函数再导出。 */
import type { CellRef, FrameAdapter } from '../types'
import { KaggleAdapterBase } from './base'
export type { KaggleHooks } from './core'
export {
  KaggleSessionAdapter,
  createTabTitleSync,
  parseKaggleNotebookKey,
  parseKaggleNotebookName,
  parseKaggleSession,
  preferredNotebookTitle,
  withPageTag,
} from './session'

export class KaggleFrameAdapter extends KaggleAdapterBase implements FrameAdapter {
  flash(cell: CellRef): void {
    const el = this.cellEl(cell)
    if (!el) return
    el.classList.add('bnc-hit')
    setTimeout(() => el.classList.remove('bnc-hit'), 1500)
  }
}

/** modelscope/index.ts — 魔搭站点门面：最终适配器 + 选择器/会话/解析函数再导出。 */
import type { FrameAdapter } from '../types'
import { ModelscopeAdapterBase } from './base'
export { MS_OUTPUT_UNAVAILABLE, MS_SEL } from './selectors'
export type { ModelscopeHooks } from './core'
export {
  ModelscopeSessionAdapter,
  modelscopeNotebookName,
  parseModelscopeNotebookKey,
  parseModelscopeSession,
} from './session'

export class ModelscopeAdapter extends ModelscopeAdapterBase implements FrameAdapter {}

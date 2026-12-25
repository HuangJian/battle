/** panel/controls.ts — 面板按钮分组表 + 模板渲染（DOM 结构与原实现逐字符一致）。 */
import type { PanelAction } from './index'

export interface ButtonSpec {
  act: PanelAction
  label: string
  title: string
}

/** 按功能分区：一行一组，组名在上；按钮顺序 = 使用频率。首组不写组名（日志键已说明用途）。 */
export const GROUPS: Array<{ label?: string; buttons: ButtonSpec[] }> = [
  {
    buttons: [
      {
        act: 'saveAndClear',
        label: '保存并清空',
        title: '排空所有输出 → 再清空 cell 输出（任一失败则不清空）',
      },
      { act: 'flush', label: '保存', title: '只排空，不清空' },
      { act: 'openLog', label: '打开日志', title: '打开 dashboard 日志页' },
    ],
  },
  {
    label: '折叠',
    buttons: [
      {
        act: 'collapseAll',
        label: '折叠全部',
        title: '每段保留顶部四行：代码 = 蓝、Markdown = 琥珀',
      },
      { act: 'expandAll', label: '展开全部', title: '代码 + Markdown 段全部展开' },
      { act: 'collapseCurrent', label: '折叠当前', title: '当前 cell 只留顶部四行' },
      { act: 'expandCurrent', label: '展开当前', title: '展开当前 cell' },
    ],
  },
  {
    label: '跳转',
    buttons: [
      { act: 'scrollTop', label: '顶', title: '笔记本滚动到顶' },
      { act: 'scrollBottom', label: '底', title: '笔记本滚动到底' },
      { act: 'jumpConfig', label: 'CFG', title: '跳转并聚焦到代码里的 CFG 行（不复制）' },
    ],
  },
]

/**
 * 浮窗要压在页面原生弹窗之上：32 位有符号整数上限。面板住 Shadow DOM、position: fixed，
 * 再加上这个 z-index 就不会被 Kaggle/Colab 的 MUI / Closure 弹层盖住。
 */

export function panelHtml(style: string): string {
  return (
    `<style>${style}</style><div class="bnc" role="group" aria-label="Notebook Companion">` +
    `<div class="hd" data-drag title="拖动移动面板"><span class="grip">⠿</span>` +
    `<span class="title">Notebook Companion</span><span class="hint">拖动</span>` +
    `<button type="button" class="min" data-min title="最小化成小方块（可拖动 · 点一下还原）"` +
    ` aria-label="最小化">–</button></div>` +
    `<div class="sess" data-sess></div>` +
    `<div class="hub" data-hub></div>` +
    GROUPS.map(
      (g) =>
        `<div class="group">${g.label ? `<div class="glabel">${g.label}</div>` : ''}<div class="row">${g.buttons
          .map(
            (b) =>
              `<button type="button" data-act="${b.act}" title="${b.title}">${b.label}</button>`,
          )
          .join('')}</div></div>`,
    ).join('') +
    `<div class="group"><div class="glabel">自动</div>` +
    `<label class="arow"><input type="checkbox" data-auto="enabled"> 每 ` +
    `<input type="number" data-auto="minutes" min="1" max="1440" step="1" inputmode="numeric">` +
    ` 分钟保存并清空</label>` +
    `<label class="arow" title="hub 不可达（连续 3 拍问不到）或整条队列静默 10 分钟 ⇒ 倒计时 60s 后停会话">` +
    `<input type="checkbox" data-idle="enabled"> 空闲自动停会话（省配额）</label>` +
    `<div class="snote">判据只看 hub 队列：没有可领的活、也没有在飞才算空闲；自主盘整课在跑时按课程 hold 算在训。停前 60s 倒计时可取消。</div></div>` +
    `<div class="group"><div class="glabel">定时（一次性 · <span data-tz></span> · 页面开着才跑）</div>` +
    `<div class="srow"><input type="text" data-sched="at" value="09:00" maxlength="5" inputmode="numeric"` +
    ` title="24 小时制 HH:MM；早于现在就是明天" placeholder="HH:MM">` +
    `<select data-sched="action" title="到点做什么">` +
    `<option value="run-cell">运行选中的 cell</option><option value="run-all">运行全部</option>` +
    `<option value="stop-session">停会话</option><option value="interrupt">中断内核</option></select></div>` +
    `<div class="srow"><button type="button" data-sched="add">设为下一次</button></div>` +
    `<label class="sack" data-ack hidden><input type="checkbox" data-sched="ack">` +
    ` 我确认到点会停止会话</label>` +
    `<div class="slist" data-sched="list"></div>` +
    `<div class="hist" data-hist hidden></div>` +
    `<div class="snote">只跑一次（执行后自动移除）；24 小时制，早于现在 = 明天；` +
    `运行 cell = 添加时选中的那一段（内容变了不跑）。</div></div>` +
    `<div class="group" data-ppo-group hidden><div class="glabel">离线训练</div>` +
    `<label class="arow"><input type="checkbox" data-ppo="enabled"> 启动后停止其它 ppo worker</label>` +
    `<div class="snote">训练 cell 开始执行时上报 stopOthers；dashboard 只让其它正在跑 PPO worker 的页停会话（日志里有 [worker] 才算，对方 15s 内取到命令）。</div></div>` +
    `<div class="status" data-tone="warn">连接中…</div>` +
    `<div class="ask" data-ask hidden><span data-ask-text></span>` +
    `<button type="button" data-ask-cancel>取消</button></div></div>` +
    `<div class="mini" data-mini hidden role="button" tabindex="0" aria-label="还原控制面板"` +
    ` title="Notebook Companion：点一下还原；拖动移动">NC</div>`
  )
}

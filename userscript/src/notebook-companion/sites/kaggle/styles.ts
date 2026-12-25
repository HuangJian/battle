/** kaggle/styles.ts — 折叠 / 定时徽标注入样式模板（原样搬运）。 */
import { FOLD_ATTR, FOLD_CLASS, SCHED_ATTR, SCHED_CLASS } from './selectors'

export const FOLD_STYLE = `
/* 折叠态：每段保留顶部四行（4lh = 四倍行高；代码 = 源码前四行，markdown = 渲染内容前四行） */
.jp-Notebook[${FOLD_ATTR}="all"] .jp-CodeCell .jp-InputArea,
.jp-CodeCell[${FOLD_ATTR}="on"] .jp-InputArea {
  max-height: calc(4lh + 4px) !important;
  overflow: hidden !important;
}
.jp-Notebook[${FOLD_ATTR}="all"] .jp-MarkdownCell .jp-RenderedMarkdown,
.jp-Notebook[${FOLD_ATTR}="all"] .jp-MarkdownCell .jp-MarkdownOutput,
.jp-MarkdownCell[${FOLD_ATTR}="on"] .jp-RenderedMarkdown,
.jp-MarkdownCell[${FOLD_ATTR}="on"] .jp-MarkdownOutput {
  max-height: calc(4lh + 4px) !important;
  overflow: hidden !important;
}
/* 代码段 = 蓝，Markdown 段 = 琥珀；折叠后一眼看出一段是什么 */
.jp-Notebook[${FOLD_ATTR}="all"] .jp-CodeCell,
.jp-CodeCell[${FOLD_ATTR}="on"] {
  position: relative !important;
  border-left: 3px solid #4c8dff !important;
  background: rgba(76, 141, 255, .06) !important;
}
.jp-Notebook[${FOLD_ATTR}="all"] .jp-MarkdownCell,
.jp-MarkdownCell[${FOLD_ATTR}="on"] {
  position: relative !important;
  border-left: 3px solid #d9a441 !important;
  background: rgba(217, 164, 65, .08) !important;
}
/* 折叠/展开按键（同时充当 CODE / MD 标签）：左边线对齐 cell，纵向中心压在 cell 顶边上。
   右上角是 Jupyter 的浮动工具条（运行/更多），所以走左上。 */
.jp-Cell { position: relative; }
.${FOLD_CLASS} {
  position: absolute; top: 0; left: 0; transform: translateY(-50%); z-index: 6;
  font: 10px/1.4 system-ui, -apple-system, sans-serif; letter-spacing: .04em;
  color: #9dbdff; background: rgba(10, 14, 20, .78);
  border: 1px solid currentColor; border-radius: 999px; padding: 0 5px;
  cursor: pointer; white-space: nowrap;
}
.${FOLD_CLASS}:hover { background: rgba(10, 14, 20, .95); }
.${FOLD_CLASS}::before { content: "CODE "; opacity: .7; }
.jp-MarkdownCell .${FOLD_CLASS} { color: #e6c36a; }
.jp-MarkdownCell .${FOLD_CLASS}::before { content: "MD "; opacity: .7; }
/* 全局折叠时单独展开一段：cell 上的 off 覆盖根属性 */
.jp-Notebook[${FOLD_ATTR}="all"] :is(.jp-CodeCell, .jp-MarkdownCell)[${FOLD_ATTR}="off"] {
  border-left: none !important;
  background: transparent !important;
}
.jp-Notebook[${FOLD_ATTR}="all"] .jp-CodeCell[${FOLD_ATTR}="off"] .jp-InputArea,
.jp-Notebook[${FOLD_ATTR}="all"] .jp-MarkdownCell[${FOLD_ATTR}="off"] .jp-RenderedMarkdown,
.jp-Notebook[${FOLD_ATTR}="all"] .jp-MarkdownCell[${FOLD_ATTR}="off"] .jp-MarkdownOutput {
  max-height: none !important;
  overflow: visible !important;
}
`

export const SCHED_STYLE = `
.jp-Cell[${SCHED_ATTR}="1"] {
  outline: 2px solid #ff9f43 !important;
  outline-offset: -2px;
}
/* 定时徽标：横向居中挂在 cell 顶部。左侧 0 处是 CODE/MD 折叠按键（纵向中心压在顶边、一半探出），
   所以上边留 16px 让位、宽度用 max-content 收窄 —— 两者不再遮挡。 */
.${SCHED_CLASS} {
  box-sizing: border-box;
  width: max-content; max-width: min(calc(100% - 96px), 520px);
  margin: 16px auto 6px; padding: 3px 12px; border-radius: 999px;
  display: flex; align-items: center; justify-content: center; gap: 6px; text-align: center;
  background: linear-gradient(90deg, #ffb020, #ff7a45);
  color: #1a1206; font: 700 12px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  letter-spacing: .02em;
  animation: bnc-sched-pulse 1.8s ease-in-out infinite;
}
@keyframes bnc-sched-pulse {
  0%, 100% { box-shadow: 0 2px 10px rgba(255, 122, 69, .30); }
  50% { box-shadow: 0 2px 18px rgba(255, 122, 69, .85); }
}
/* 非 cell 任务（运行全部/停会话/中断内核）没有目标 cell ⇒ 帧顶部悬浮徽标 + 倒计时 */
.bnc-sched-banner {
  position: fixed; top: 6px; left: 50%; transform: translateX(-50%);
  z-index: 2147483645; display: flex; flex-direction: column; gap: 3px;
  max-width: min(92vw, 560px); pointer-events: none;
}
.bnc-sched-banner .bnc-sched-brow {
  padding: 4px 12px; border-radius: 999px; text-align: center;
  background: linear-gradient(90deg, #ffb020, #ff7a45);
  color: #1a1206; font: 700 12px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  letter-spacing: .02em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  box-shadow: 0 2px 12px rgba(255, 122, 69, .45);
  animation: bnc-sched-pulse 1.8s ease-in-out infinite;
}
`

/** colab/styles.ts — 折叠 / 定时徽标注入样式与私有属性名（原样搬运）。 */
export const FOLD_ATTR = 'data-bnc-fold'
export const FOLD_CLASS = 'bnc-fold'
export const FOLD_STYLE_ID = 'bnc-colab-fold-style'
export const SCHED_STYLE_ID = 'bnc-colab-sched-style'
export const SCHED_CLASS = 'bnc-sched'
export const SCHED_ATTR = 'data-bnc-sched'
export const SCHED_BANNER_ID = 'bnc-sched-banner'
export const SCHED_BANNER_ROW = 'bnc-sched-brow'
export const HIT_CLASS = 'bnc-hit'

/**
 * 折叠 = 每段只留顶部四行（代码蓝 / 文本琥珀）。Colab 原生的「Hide code」是整段藏掉，
 * 留不下四行 ⇒ 与 Kaggle 同一套做法：私有属性 + 注入样式，`off` 在全局折叠时覆盖成展开。
 */
export const FOLD_STYLE = `
.notebook-cell-list[data-bnc-fold="all"] .cell.code .inputarea,
.notebook-cell-list[data-bnc-fold="all"] .cell.code .editor.lazy-editor,
.cell.code[data-bnc-fold="on"] .inputarea,
.cell.code[data-bnc-fold="on"] .editor.lazy-editor,
.notebook-cell-list[data-bnc-fold="all"] .cell.text :is(.editor-container, .text-top-div),
.cell.text[data-bnc-fold="on"] :is(.editor-container, .text-top-div) {
  max-height: calc(4lh + 4px) !important;
  overflow: hidden !important;
}
/* 折叠后只有四行高：往上贴住上一个 cell（工具栏/浮层互相压住）⇒ 上下留出间距。
   代码 = 蓝，文本 = 琥珀，与 Kaggle 同口径；徽标同色，一眼看出这段是什么。 */
.cell.code[data-bnc-fold="on"],
.notebook-cell-list[data-bnc-fold="all"] .cell.code:not([data-bnc-fold="off"]) {
  position: relative !important;
  margin: 10px 0 !important;
  border-left: 3px solid #4c8dff !important;
  background: rgba(76, 141, 255, .06) !important;
}
.cell.text[data-bnc-fold="on"],
.notebook-cell-list[data-bnc-fold="all"] .cell.text:not([data-bnc-fold="off"]) {
  position: relative !important;
  margin: 10px 0 !important;
  border-left: 3px solid #d9a441 !important;
  background: rgba(217, 164, 65, .08) !important;
}
/* 全局折叠时单独展开一段：回到本色（margin 不复位，免得展开瞬间跳动） */
.notebook-cell-list[data-bnc-fold="all"] .cell.notebook-cell[data-bnc-fold="off"] {
  border-left: none !important;
  background: transparent !important;
}
.notebook-cell-list[data-bnc-fold="all"] .cell.notebook-cell[data-bnc-fold="off"] .inputarea,
.notebook-cell-list[data-bnc-fold="all"] .cell.notebook-cell[data-bnc-fold="off"] .editor.lazy-editor,
.notebook-cell-list[data-bnc-fold="all"] .cell.notebook-cell[data-bnc-fold="off"] :is(.editor-container, .text-top-div) {
  max-height: none !important;
  overflow: visible !important;
}
/* 折叠/展开按键（同时充当 CODE / MD 徽标）：左边线对齐 cell，纵向中心压在 cell 顶边上。
   右上角是 Colab 的 cell 工具条（删除/更多…），所以走左上。 */
.cell.notebook-cell { position: relative; }
.${FOLD_CLASS} {
  position: absolute; top: 0; left: 0; transform: translateY(-50%); z-index: 7;
  padding: 0 6px; border-radius: 999px; cursor: pointer; white-space: nowrap;
  font: 10px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; letter-spacing: .04em;
  color: #2f6fd0; background: rgba(255, 255, 255, .92);
  border: 1px solid currentColor;
}
.${FOLD_CLASS}:hover { background: #fff; }
.${FOLD_CLASS}::before { content: "CODE "; opacity: .7; }
.cell.text .${FOLD_CLASS} { color: #9a6a10; }
.cell.text .${FOLD_CLASS}::before { content: "MD "; opacity: .7; }
.${HIT_CLASS} { outline: 3px solid #4c8dff !important; outline-offset: -3px; }
`

export const SCHED_STYLE = `
.cell.notebook-cell[${SCHED_ATTR}="1"] { outline: 2px solid #ff9f43 !important; outline-offset: -2px; }
.${SCHED_CLASS} {
  margin: 2px 6px 4px; padding: 3px 10px; border-radius: 6px;
  display: flex; align-items: center; gap: 6px;
  background: linear-gradient(90deg, #ffb020, #ff7a45);
  color: #1a1206; font: 700 12px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  letter-spacing: .02em;
}
.${SCHED_BANNER_ID} {
  position: fixed; top: 6px; left: 50%; transform: translateX(-50%);
  z-index: 2147483645; display: flex; flex-direction: column; gap: 3px;
  max-width: min(92vw, 560px); pointer-events: none;
}
.${SCHED_BANNER_ID} .${SCHED_BANNER_ROW} {
  padding: 4px 12px; border-radius: 999px; text-align: center;
  background: linear-gradient(90deg, #ffb020, #ff7a45);
  color: #1a1206; font: 700 12px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  box-shadow: 0 2px 12px rgba(255, 122, 69, .45);
}
`

// ────────────────────────── URL → 会话 / notebook 键 ──────────────────────────

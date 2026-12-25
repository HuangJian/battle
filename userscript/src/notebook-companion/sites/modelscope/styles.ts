/** modelscope/styles.ts — 注入样式与私有属性名（原样搬运）。 */
export const FOLD_ATTR = 'data-bnc-fold'
export const FOLD_CLASS = 'bnc-ms-fold'
export const SCHED_ATTR = 'data-bnc-sched'
export const SCHED_CLASS = 'bnc-sched'
export const SCHED_BANNER_ID = 'bnc-sched-banner'
export const SCHED_BANNER_ROW = 'bnc-sched-brow'
export const HIT_CLASS = 'bnc-hit'
export const STYLE_ID = 'bnc-ms-style'

/**
 * 折叠是**脚本自己的层**（不改 VS Code 状态）：行上 `data-bnc-fold="on"` ⇒ 裁到顶部四行；
 * 行是 `position: absolute` 的列表项 ⇒ 绝对定位的按键/徽标不会挤动 cell 布局。
 */
export const STYLE = `
.monaco-list-row[${FOLD_ATTR}='on'] .cell-inner-container {
  max-height: calc(4lh + 40px) !important;
  overflow: hidden !important;
}
.${FOLD_CLASS} {
  position: absolute; top: 2px; right: 12px; z-index: 6;
  font: 10px/1.4 system-ui, -apple-system, sans-serif; letter-spacing: .04em;
  color: #9dbdff; background: rgba(10, 14, 20, .78);
  border: 1px solid currentColor; border-radius: 999px; padding: 0 5px;
  cursor: pointer; white-space: nowrap;
}
.monaco-list-row[${SCHED_ATTR}='1'] .cell-inner-container {
  outline: 2px solid #ff9f43 !important;
  outline-offset: -2px;
}
.${SCHED_CLASS} {
  position: absolute; top: 2px; left: 50%; transform: translateX(-50%); z-index: 7;
  padding: 3px 12px; border-radius: 999px;
  background: linear-gradient(90deg, #ffb020, #ff7a45);
  color: #1a1206; font: 700 11px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  white-space: nowrap;
}
.${HIT_CLASS} .cell-inner-container {
  outline: 2px solid #4c8dff !important;
  outline-offset: -2px;
}
#${SCHED_BANNER_ID} {
  position: fixed; top: 6px; left: 50%; transform: translateX(-50%);
  z-index: 2147483645; display: flex; flex-direction: column; gap: 3px;
  max-width: min(92vw, 560px); pointer-events: none;
}
#${SCHED_BANNER_ID} .${SCHED_BANNER_ROW} {
  padding: 4px 12px; border-radius: 999px; text-align: center;
  background: linear-gradient(90deg, #ffb020, #ff7a45);
  color: #1a1206; font: 700 12px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
`

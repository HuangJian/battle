/** panel/styles.ts — 面板注入样式与 z-index（原样搬运）。 */
export const PANEL_Z_INDEX = 2147483647

export const STYLE = `
:host { all: initial; }
.bnc {
  position: fixed; right: 16px; bottom: 16px; z-index: ${PANEL_Z_INDEX};
  font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #e8eef7; background: rgba(16, 22, 32, .94);
  border: 1px solid rgba(120, 170, 255, .35); border-radius: 10px;
  box-shadow: 0 8px 28px rgba(0, 0, 0, .45); padding: 8px; width: 292px;
}
.bnc[data-dragging="1"] { box-shadow: 0 12px 34px rgba(0, 0, 0, .6); user-select: none; }
.hd {
  display: flex; align-items: center; gap: 6px; margin: -2px -2px 6px;
  padding: 2px; cursor: move; touch-action: none; user-select: none;
  color: #9fb3cc; font-size: 11px; letter-spacing: .02em;
}
.bnc[data-dragging="1"] .hd { cursor: grabbing; }
.hd .grip { opacity: .55; }
.hd .title { flex: 1 1 auto; }
.hd .hint { opacity: .45; }
.hd .min {
  flex: 0 0 auto; min-width: 0; width: 20px; height: 18px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  font: 700 12px/1 system-ui, sans-serif; color: #9fb3cc;
  background: #1b2738; border: 1px solid #2d4a70; border-radius: 4px; cursor: pointer;
}
.hd .min:hover { background: #24354b; color: #dbe7ff; }
.bnc[hidden] { display: none; }
/* 最小化后的小方块：自己是拖拽手柄，点一下还原。 */
.mini {
  position: fixed; right: 16px; bottom: 16px; z-index: ${PANEL_Z_INDEX};
  width: 42px; height: 42px; display: flex; align-items: center; justify-content: center;
  color: #dbe7ff; background: rgba(16, 22, 32, .94);
  border: 1px solid rgba(120, 170, 255, .45); border-radius: 10px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, .45);
  font: 700 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif; letter-spacing: .06em;
  cursor: move; touch-action: none; user-select: none;
}
.mini:hover { border-color: rgba(120, 170, 255, .8); }
.mini[hidden] { display: none; }
.mini[data-dragging="1"] { cursor: grabbing; box-shadow: 0 10px 26px rgba(0, 0, 0, .6); }
.mini:focus-visible { outline: 2px solid #4c8dff; outline-offset: 2px; }
.group { margin-top: 8px; }
.group:first-of-type { margin-top: 0; }
.glabel { color: #7f93ad; font-size: 10px; letter-spacing: .08em; margin-bottom: 3px; }
.row { display: flex; flex-wrap: wrap; gap: 4px; }
button {
  flex: 1 1 auto; min-width: 56px; padding: 5px 7px; cursor: pointer;
  color: #dbe7ff; background: #1b2738; border: 1px solid #2d4a70; border-radius: 6px;
  font: inherit;
}
button:hover { background: #24354b; }
button:disabled { opacity: .45; cursor: not-allowed; }
button[data-act="saveAndClear"] { background: #1e5a3a; border-color: #2f8a58; flex-basis: 100px; }
.sess { margin: 0 0 6px; color: #7f93ad; font-size: 10px; line-height: 1.3; word-break: break-all; }
.sess:empty { display: none; }
.hub { margin: 0 0 6px; color: #9fb3cc; font-size: 10px; line-height: 1.35; word-break: break-all; }
.hub:empty { display: none; }
.hub[data-tone="ok"] { color: #7fd6a2; }
.hub[data-tone="warn"] { color: #e6c36a; }
.hub[data-tone="error"] { color: #ff8d8d; }
.status { margin-top: 6px; min-height: 16px; color: #9fb3cc; word-break: break-all; }
.status[data-tone="ok"] { color: #7fd6a2; }
.status[data-tone="warn"] { color: #e6c36a; }
.status[data-tone="error"] { color: #ff8d8d; }
.srow { display: flex; gap: 4px; margin-bottom: 4px; }
.srow input[data-sched="at"], .srow select {
  padding: 3px 4px; color: #dbe7ff;
  background: #1b2738; border: 1px solid #2d4a70; border-radius: 6px; font: inherit;
}
/* 只要 HH:MM：定宽居中，别把动作下拉挤到下一行 */
.srow input[data-sched="at"] {
  flex: 0 0 auto; box-sizing: border-box; width: 60px; min-width: 0; text-align: center;
}
.srow select { flex: 1 1 auto; min-width: 0; }
.srow button { flex: 0 0 auto; min-width: 48px; }
.arow { display: flex; align-items: center; gap: 4px; font-size: 11px; }
.arow input[type="number"] {
  width: 54px; box-sizing: border-box; padding: 2px 4px; text-align: center;
  color: #dbe7ff; background: #1b2738; border: 1px solid #2d4a70; border-radius: 6px; font: inherit;
}
.arow input[type="number"]:disabled { opacity: .45; }
.arow input[type="checkbox"] { accent-color: #4c8dff; }
.sack { display: flex; gap: 4px; align-items: center; color: #e6c36a; font-size: 10px; margin-bottom: 4px; }
.sack[hidden] { display: none; }
.slist { display: flex; flex-direction: column; gap: 3px; }
.sitem { display: flex; gap: 4px; align-items: center; font-size: 11px; }
.sitem .stext { flex: 1 1 auto; word-break: break-all; }
.sitem .snext { color: #7f93ad; font-size: 10px; white-space: nowrap; }
.sitem button { flex: 0 0 auto; min-width: 0; padding: 1px 5px; }
.snote { margin-top: 3px; color: #7f93ad; font-size: 10px; }
.hist { margin-top: 6px; padding-top: 4px; border-top: 1px solid rgba(120, 170, 255, .18); }
.hist[hidden] { display: none; }
.hist .hlabel { color: #7f93ad; font-size: 10px; letter-spacing: .08em; margin-bottom: 3px; }
.hitem { display: flex; flex-wrap: wrap; gap: 4px; align-items: baseline; font-size: 11px; }
.hitem .hat { color: #7f93ad; font-size: 10px; white-space: nowrap; }
.hitem[data-ok="0"] { color: #ff8d8d; }
.hitem .hwhy { color: #7f93ad; font-size: 10px; word-break: break-all; }
.ask {
  display: flex; gap: 6px; align-items: center; margin-top: 6px; padding: 4px 6px;
  border: 1px solid #7d6b33; border-radius: 6px; background: rgba(125, 107, 51, .18);
  color: #e6c36a; font-size: 11px;
}
.ask[hidden] { display: none; }
.ask span { flex: 1 1 auto; }
.ask button { flex: 0 0 auto; min-width: 44px; }
`

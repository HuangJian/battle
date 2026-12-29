/**
 * report-html.ts — HTML report generators for the simulation runners
 * (refactor.trae.md §2.7). Pure string-building: no argv access, no I/O,
 * no scheduling — callers own the run loop and write the file.
 *
 * Two report families live here:
 *   1. God AI 胜率扫描（sweep-winrate.ts）：35 关 × 种子 × 难度，buildHtml。
 *   2. Rule AI 满池仿真（eval-course-ckpt --policy rule）：每局一行 JSONL，
 *      aggregateRulePool / diffRulePools / buildRulePoolHtml。
 */
import { STAGES } from '../../src/config/stages'
import { START_LIVES, TICK_MS } from '../../src/constants'
import type { WinrateSnapshot } from './winrate-history'

export interface StageAgg {
  wins: number
  killsSum: number
  baseDestroyed: number
  gameovers: number
  timeouts: number
  total: number
}
export interface DiffAgg {
  name: string
  stages: StageAgg[]
  wins: number
  killsSum: number
  baseDestroyed: number
  gameovers: number
  timeouts: number
  total: number
  wallMs: number
}

export function pct(n: number, d: number): number {
  return d > 0 ? (n / d) * 100 : 0
}
export function mean(n: number, d: number): number {
  return d > 0 ? n / d : 0
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export interface ReportMeta {
  ranAt: string
  seedsCount: number
}

function fmtTime(iso: string): string {
  try {
    const d = new Date(iso)
    return isNaN(d.getTime()) ? iso : d.toLocaleString()
  } catch {
    return iso
  }
}

// ----- compact run shape embedded into the HTML payload -----
export interface CompactStage {
  w: number // win rate %
  k: number // avg kills
  b: number // base-destroyed rate %
}
interface CompactDiff extends CompactStage {
  stages: CompactStage[]
}
interface CompactRun {
  id: string
  label: string
  /** When the sweep ran (drives timeline ordering). */
  ranAt: string
  /** `ranAt` pre-formatted to the generating machine's local time — display only. */
  at: string
  git: string
  seeds: number
  stageCount: number
  diffs: Record<string, CompactDiff>
}

export function compactCurrent(aggs: DiffAgg[], ctx: ReportMeta): CompactRun {
  const diffs: Record<string, CompactDiff> = {}
  for (const a of aggs) {
    diffs[a.name] = {
      w: pct(a.wins, a.total),
      k: mean(a.killsSum, a.total),
      b: pct(a.baseDestroyed, a.total),
      stages: a.stages.map((s) => ({
        w: pct(s.wins, s.total),
        k: mean(s.killsSum, s.total),
        b: pct(s.baseDestroyed, s.total),
      })),
    }
  }
  const ranAt = new Date().toISOString()
  return {
    id: '__current__',
    label: '当前运行',
    ranAt: ctx.ranAt,
    at: fmtTime(ranAt),
    git: '',
    seeds: ctx.seedsCount,
    stageCount,
    diffs,
  }
}

export function compactSnapshot(s: WinrateSnapshot, ctx: ReportMeta): CompactRun {
  const diffs: Record<string, CompactDiff> = {}
  for (const d of s.perDifficulty) {
    const stagesSrc = s.perStage.find((p) => p.name === d.name)?.stages ?? []
    diffs[d.name] = {
      w: d.winRate,
      k: d.avgKills,
      b: d.baseDestroyedRate,
      stages: stagesSrc.map((x) => ({ w: x.winRate, k: x.avgKills, b: x.baseDestroyedRate })),
    }
  }
  const ranAt: string = s.generatedAt || s.savedAt
  Boolean(ctx)
  return {
    id: s.id,
    label: s.label,
    ranAt,
    at: fmtTime(ranAt),
    git: s.git ? `${s.git.commit}${s.git.dirty ? '+dirty' : ''}` : '',
    seeds: s.scope?.seedsCount ?? 0,
    stageCount: s.scope?.stageCount ?? 0,
    diffs,
  }
}

const stageCount = STAGES.length

// ----- shared report chrome (used by both report families) -----
// `__GRID_COLS__` is substituted per report because `.grid` column count is
// data-dependent (difficulties for the sweep, stat cards for a rule pool).
const REPORT_CSS = `:root{--bg:#fafafa;--card:#fff;--ink:#1a1a1a;--muted:#666;--line:#e3e3e3;--accent:#2563eb;}
*{box-sizing:border-box}
body{font:14px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--ink);margin:0;padding:24px;}
h1{font-size:22px;margin:0 0 4px}
.sub{color:var(--muted);margin:0 0 20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px;margin-bottom:18px;box-shadow:0 1px 2px rgba(0,0,0,.04)}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{border:1px solid var(--line);padding:6px 9px;text-align:center}
th{background:#eef1f5;font-weight:600;cursor:pointer;user-select:none}
th:hover{background:#e2e8f0}
th.sort-asc::after{content:' ▲';font-size:10px}
th.sort-desc::after{content:' ▼';font-size:10px}
td:first-child,th:first-child{text-align:left}
tbody tr:nth-child(odd){background:#fff}
tbody tr:nth-child(even){background:#f4f7fb}
tbody tr:hover{background:#fff2cc}
.bar{height:14px;border-radius:7px;background:linear-gradient(90deg,#2563eb,#60a5fa)}
.cmd{background:#0f172a;color:#e2e8f0;padding:10px 12px;border-radius:6px;font:13px/1.4 ui-monospace,Menlo,Consolas,monospace;overflow-x:auto;margin:8px 0}
.hint{color:var(--muted);font-size:12px;margin:6px 0 0}
button{cursor:pointer;font:13px sans-serif;padding:6px 12px;border:1px solid var(--line);border-radius:6px;background:#fff}
button:hover{background:#f0f4ff}
.grid{display:grid;grid-template-columns:repeat(__GRID_COLS__,1fr);gap:16px}
.col h3{font-size:14px;margin:0 0 6px}
ul{margin:0;padding-left:18px}
li{margin:2px 0}
.legend{display:flex;gap:18px;margin:10px 0}
.tag{display:inline-flex;align-items:center;gap:6px;color:var(--muted)}
.dot{width:10px;height:10px;border-radius:50%}
.snaps{display:flex;flex-direction:column;gap:4px;max-height:240px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:8px;margin:8px 0}
.snap{display:grid;grid-template-columns:20px 1fr auto;align-items:center;gap:8px;padding:4px 6px;border-radius:6px;cursor:pointer}
.snap:hover{background:#f4f7fb}
.snapMain{font-weight:600}
.snapMeta{color:var(--muted);font-size:12px}
.warn{color:#b45309;background:#fef3c7;border-radius:4px;padding:0 5px;margin-left:6px;font-size:11px}
.row{display:flex;align-items:center;gap:8px;margin:8px 0;flex-wrap:wrap}
.up{color:#15803d;font-weight:600}
.down{color:#b91c1c;font-weight:600}
.flat{color:var(--muted)}
select{font:13px sans-serif;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:#fff}
.cmds{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:18px}
.cmdcard{flex:1;min-width:240px;display:flex;flex-direction:column;gap:6px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;box-shadow:0 1px 2px rgba(0,0,0,.04)}
.cmdname{font-weight:600;font-size:13px;cursor:help}
.cmdbox{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:#0f172a;color:#e2e8f0;padding:8px 10px;border-radius:6px;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace}
.cmdbox code{white-space:nowrap}
.cmdcard button{align-self:flex-start}
.baseline-cell{font-variant-numeric:tabular-nums;white-space:nowrap}
.up,.down{padding:0 2px;border-radius:3px}
.floating-nav{position:fixed;top:14px;right:14px;z-index:50;display:flex;flex-direction:column;align-items:flex-end;gap:6px}
.nav-toggle{font:13px sans-serif;padding:6px 12px;border:1px solid var(--line);border-radius:8px;background:var(--accent);color:#fff;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.15)}
.nav-body{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 6px;display:flex;flex-direction:column;gap:2px;box-shadow:0 2px 8px rgba(0,0,0,.12);min-width:128px}
.nav-body a{color:var(--ink);text-decoration:none;padding:5px 10px;border-radius:6px;font-size:13px;white-space:nowrap}
.nav-body a:hover{background:#f0f4ff}
.floating-nav.collapsed .nav-body{display:none}
:target{scroll-margin-top:16px}`

/** Substitute the `.grid` column count (difficulty / stat-card layout). */
function reportCss(cols: number): string {
  return REPORT_CSS.replace('__GRID_COLS__', String(cols))
}

/** Click-to-copy for buttons carrying a `data-cmd` payload. */
const COPY_CMD_JS = `document.addEventListener('click',function(e){
  var b=e.target&&e.target.closest?e.target.closest('.copyCmd'):null;
  if(!b)return;
  var cmd=b.getAttribute('data-cmd')||'';
  navigator.clipboard.writeText(cmd).then(function(){
    var o=b.textContent;b.textContent='已复制!';
    setTimeout(function(){b.textContent=o;},1200);
  });
});`

/** Click-to-sort for every table in the document (shared by both reports). */
const SORTABLE_JS = `(function(){
  function makeSortable(table){
    var thead=table.querySelector('thead');if(!thead)return;
    var hrs=thead.querySelectorAll('tr');if(!hrs.length)return;
    var headRow=hrs[hrs.length-1];
    var ths=Array.prototype.slice.call(headRow.querySelectorAll('th'));
    if(!ths.length)return;
    ths.forEach(function(th,col){
      th.addEventListener('click',function(){
        var tbody=table.querySelector('tbody');if(!tbody)return;
        var rows=Array.prototype.slice.call(tbody.querySelectorAll('tr'));
        var asc=th.dataset.asc!=='1';
        ths.forEach(function(o){o.classList.remove('sort-asc','sort-desc');o.dataset.asc='';});
        th.classList.add(asc?'sort-asc':'sort-desc');
        th.dataset.asc=asc?'1':'0';
        var cell=function(r){var c=r.querySelectorAll('td');if(!c[col])return '';var td=c[col];if(td.dataset&&td.dataset.sort!==undefined)return td.dataset.sort;return td.textContent.trim();};
        rows.sort(function(a,b){
          var va=cell(a);
          var vb=cell(b);
          var na=parseFloat(va.replace(/[%,]/g,''));
          var nb=parseFloat(vb.replace(/[%,]/g,''));
          var c;
          if(!isNaN(na)&&!isNaN(nb))c=na-nb;else c=va.localeCompare(vb,'zh');
          return asc?c:-c;
        });
        rows.forEach(function(r){tbody.appendChild(r);});
      });
    });
  }
  window.makeSortable = makeSortable;
  document.querySelectorAll('table').forEach(makeSortable);
})();`

export function buildHtml(
  aggs: DiffAgg[],
  unionWorst: number[],
  scope: { seedsCount: number; maxTicks: number },
  history: WinrateSnapshot[],
  meta: { modeSuffix: string },
): string {
  const totalRuns = aggs.reduce((n, a) => n + a.total, 0)
  const maxWin = Math.max(...aggs.map((a) => pct(a.wins, a.total)))

  // ----- history payload embedded for client-side diffing -----
  const histRuns = history.map((s) =>
    compactSnapshot(s, { ranAt: s.generatedAt || s.savedAt, seedsCount: s.scope?.seedsCount ?? 0 }),
  )
  const historyPayload = JSON.stringify({
    current: compactCurrent(aggs, {
      ranAt: new Date().toISOString(),
      seedsCount: scope.seedsCount,
    }),
    snapshots: histRuns,
    diffNames: aggs.map((a) => a.name),
    stageNames: STAGES.map((s) => s.name),
  })
  const histList =
    histRuns.length === 0
      ? `<p class="hint">尚无历史快照。先运行上面的「记录历史快照」命令，之后每次重跑 sweep 都会在此显示胜率变化。</p>`
      : `<div class="snaps">${[...histRuns]
          .reverse()
          .map((r, k) => {
            const scopeNote =
              r.stageCount && r.stageCount !== stageCount
                ? `<span class="warn" title="关卡数与当前不一致，逐关对比可能错位">关数 ${r.stageCount}</span>`
                : ''
            return `<label class="snap"><input type="checkbox" class="snapChk" value="${escHtml(r.id)}"${k === 0 ? ' checked' : ''}>
            <span class="snapMain">${escHtml(r.label)}</span>
            <span class="snapMeta">${escHtml(r.at)} ｜ ${escHtml(r.git || 'no-git')} ｜ ${r.seeds} 种子 ${scopeNote}</span></label>`
          })
          .join('')}</div>
      <div class="row">
        <button onclick="selAll(true)">全选</button>
        <button onclick="selAll(false)">清空</button>
        <span class="hint" style="margin-left:8px">勾选任意多个快照进行对比；Δ 以「当前运行」为参照。</span>
      </div>`

  const summaryRows = aggs
    .map((a) => {
      const losses = a.total - a.wins
      return `<tr><td><b>${a.name}</b></td>
        <td>${pct(a.wins, a.total).toFixed(1)}%</td>
        <td>${mean(a.killsSum, a.total).toFixed(2)}</td>
        <td>${pct(a.baseDestroyed, a.total).toFixed(1)}%</td>
        <td>${pct(a.baseDestroyed, losses).toFixed(1)}%</td>
        <td>${a.timeouts}</td></tr>`
    })
    .join('')

  // comparison table
  const cmpRows = unionWorst
    .map((i) => {
      const cells = aggs
        .map((a) => {
          const s = a.stages[i]
          return `<td>${pct(s.wins, s.total).toFixed(1)}%</td><td>${mean(s.killsSum, s.total).toFixed(1)}</td><td>${pct(s.baseDestroyed, s.total).toFixed(1)}%</td>`
        })
        .join('')
      return `<tr><td>${i + 1}</td><td>${STAGES[i].name}</td>${cells}</tr>`
    })
    .join('')
  // Flattened single-row header so the comparison table is uniformly sortable.
  const cmpHeadFlat = ['关 #', '关名']
    .concat(...aggs.map((a) => [`${a.name} 胜率`, `${a.name} 击杀`, `${a.name} 基地毁`]))
    .map((h) => `<th>${h}</th>`)
    .join('')

  // full appendix
  const fullRows = Array.from({ length: stageCount }, (_, i) => {
    const wr = aggs
      .map((a) => pct(a.stages[i].wins, a.stages[i].total).toFixed(1) + '%')
      .join('</td><td>')
    return `<tr><td>${i + 1}</td><td>${STAGES[i].name}</td><td>${wr}</td></tr>`
  }).join('')

  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>God AI 胜率扫描</title>
<style>
${reportCss(aggs.length)}
</style></head><body>
<h1>God AI 胜率扫描报告${meta.modeSuffix}</h1>
<p class="sub">范围：${stageCount} 关 × ${scope.seedsCount} 种子 × ${aggs.length} 难度 = ${totalRuns} 局 ｜ 默认 God AI 参数，无人工操作 ｜ 生成于 ${new Date().toLocaleString()}</p>

<div class="floating-nav" id="floatingNav">
  <button class="nav-toggle" onclick="toggleNav()">☰ 导航</button>
  <nav class="nav-body">
    <a href="#sec-cmd">命令区</a>
    <a href="#sec-hist">历史对比</a>
    <a href="#sec-overview">总体概览</a>
    <a href="#sec-cmp">劣关对比</a>
    <a href="#sec-detail">全关明细</a>
  </nav>
</div>

<div class="cmds" id="sec-cmd">
  <div class="cmdcard">
    <div class="cmdname" title="默认输出到 reports/winrate/（已 gitignore）。可加 --difficulties / --seeds / --out / --no-history">重新生成报告</div>
    <div class="cmdbox"><code id="cmd">bun tools/sim/sweep-winrate.ts --difficulties classic,hard,chaos --seeds 1-60</code></div>
    <button onclick="copyCmd(this,'cmd')">复制</button>
  </div>
  <div class="cmdcard">
    <div class="cmdname" title="对指定关批量跑 God AI，只保存未通关录像。替换 --stage / --difficulty；--size 为并行样本数">生成失败录像</div>
    <div class="cmdbox"><code id="cmd2">bun tools/optimize/level-sim.ts --stage 33 --difficulty hard --max-ticks 300000 --size 20 --save-replays --replay-failures-only --no-output</code></div>
    <button onclick="copyCmd(this,'cmd2')">复制</button>
  </div>
  <div class="cmdcard">
    <div class="cmdname" title="把本次数据存档到 reports/winrate/history/。--label 说明来源 ｜ --list 查看 ｜ --from 归档旧数据">记录历史快照</div>
    <div class="cmdbox"><code id="cmd3">bun tools/sim/snapshot-winrate.ts --label "改动说明"</code></div>
    <button onclick="copyCmd(this,'cmd3')">复制</button>
  </div>
</div>

<div class="card" id="sec-hist">
  <h2>历史对比（胜率变化）</h2>
  ${histList}
  <div id="histBody" style="display:${histRuns.length ? 'block' : 'none'}">
    <h3 style="font-size:14px;margin:14px 0 6px">总体趋势</h3>
    <table id="trendTable"><thead></thead><tbody></tbody></table>
    <div class="row" style="margin-top:14px">
      <label>逐关对比基准：</label>
      <select id="baseSel" onchange="renderStageDelta()"></select>
      <label><input type="checkbox" id="onlyChanged" onchange="renderStageDelta()" checked> 只看有变化的关</label>
    </div>
    <table id="stageDeltaTable"><thead></thead><tbody></tbody></table>
  </div>
</div>

<div class="card" id="sec-overview">
  <h2>总体概览</h2>
  <table><thead><tr><th>难度</th><th>胜率</th><th>平均击杀</th><th>基地被毁比例</th><th>败局中基地被毁</th><th>超时</th></tr></thead>
  <tbody>${summaryRows}</tbody></table>
  <div class="legend">${aggs
    .map(
      (a, k) =>
        `<span class="tag"><span class="dot" style="background:hsl(${k * 120},70%,50%)"></span>${a.name} ${pct(a.wins, a.total).toFixed(1)}%</span>`,
    )
    .join('')}</div>
  <div style="display:flex;gap:24px;align-items:flex-end">
    ${aggs
      .map(
        (a, k) =>
          `<div style="flex:1"><div class="bar" style="width:${(pct(a.wins, a.total) / maxWin) * 100}%;background:hsl(${k * 120},70%,50%)"></div><div style="margin-top:4px;color:var(--muted)">${a.name}</div></div>`,
      )
      .join('')}
  </div>
</div>

<div class="card" id="sec-cmp">
  <h2>劣关横向对比（三难度并排）</h2>
  <table><thead><tr>${cmpHeadFlat}</tr></thead>
  <tbody>${cmpRows}</tbody></table>
</div>

<div class="card" id="sec-detail">
  <h2>全 35 关胜率明细（附录）</h2>
  <table><thead><tr><th>关 #</th><th>关名</th>${aggs.map((a) => `<th>${a.name} 胜率</th>`).join('')}</tr></thead>
  <tbody>${fullRows}</tbody></table>
</div>
<script>
function copyCmd(btn,id){
  var t=document.getElementById(id).textContent;
  navigator.clipboard.writeText(t).then(function(){
    var o=btn.textContent;btn.textContent='已复制!';
    setTimeout(function(){btn.textContent=o;},1200);
  });
}
function toggleNav(){
  var n=document.getElementById('floatingNav');
  if(n)n.classList.toggle('collapsed');
}
${SORTABLE_JS}

/* ===== history comparison ===== */
var HIST = ${historyPayload};

function esc(s){var d=document.createElement('span');d.textContent=String(s==null?'':s);return d.innerHTML;}
function delta(now, was){
  if(was==null||isNaN(was))return '<span class="flat">—</span>';
  var d=now-was;
  if(Math.abs(d)<0.05)return '<span class="flat">0.0</span>';
  return '<span class="'+(d>0?'up':'down')+'">'+(d>0?'+':'')+d.toFixed(1)+'</span>';
}
function findRun(id){
  if(id==='__current__')return HIST.current;
  for(var i=0;i<HIST.snapshots.length;i++){if(HIST.snapshots[i].id===id)return HIST.snapshots[i];}
  return null;
}
function selectedRuns(){
  var out=[];
  document.querySelectorAll('.snapChk').forEach(function(c){
    if(c.checked){var r=findRun(c.value);if(r)out.push(r);}
  });
  out.sort(function(a,b){return a.ranAt<b.ranAt?1:a.ranAt>b.ranAt?-1:0;});
  return out;
}
function selAll(on){
  document.querySelectorAll('.snapChk').forEach(function(c){c.checked=on;});
  renderHistory();
}
function renderTrend(runs){
  var t=document.getElementById('trendTable');
  var names=HIST.diffNames;
  var head='<tr><th>快照</th><th>运行时间</th><th>git</th><th>种子</th>';
  names.forEach(function(n){head+='<th>'+esc(n)+' 胜率</th><th>'+esc(n)+' Δ</th><th>'+esc(n)+' 击杀</th><th>'+esc(n)+' 基地毁</th>';});
  head+='</tr>';
  t.querySelector('thead').innerHTML=head;
  var cur=HIST.current;
  var body='<tr><td><b>当前运行</b></td><td>'+esc(cur.at)+'</td><td>—</td><td>'+cur.seeds+'</td>';
  names.forEach(function(n){
    var c=cur.diffs[n];
    body+= c?('<td><b>'+c.w.toFixed(1)+'%</b></td><td class="flat">基准</td><td>'+c.k.toFixed(2)+'</td><td>'+c.b.toFixed(1)+'%</td>'):'<td>—</td><td>—</td><td>—</td><td>—</td>';
  });
  body+='</tr>';
  runs.forEach(function(r){
    body+='<tr><td>'+esc(r.label)+'</td><td>'+esc(r.at)+'</td><td>'+esc(r.git||'—')+'</td><td>'+r.seeds+'</td>';
    names.forEach(function(n){
      var s=r.diffs[n], c=cur.diffs[n];
      if(!s){body+='<td>—</td><td>—</td><td>—</td><td>—</td>';return;}
      body+='<td>'+s.w.toFixed(1)+'%</td><td>'+(c?delta(c.w,s.w):'—')+'</td><td>'+s.k.toFixed(2)+'</td><td>'+s.b.toFixed(1)+'%</td>';
    });
    body+='</tr>';
  });
  t.querySelector('tbody').innerHTML=body;
}
function renderStageDelta(){
  var t=document.getElementById('stageDeltaTable');
  var sel=document.getElementById('baseSel');
  var base=sel&&sel.value?findRun(sel.value):null;
  var names=HIST.diffNames, cur=HIST.current;
  if(!base){t.querySelector('thead').innerHTML='';t.querySelector('tbody').innerHTML='<tr><td colspan="3">未选择基准快照</td></tr>';return;}
  var head='<tr><th>关 #</th><th>关名</th>'+names.map(function(n){return '<th>'+esc(n)+'</th>';}).join('')+'</tr>';
  t.querySelector('thead').innerHTML=head;
  var onlyChanged=document.getElementById('onlyChanged').checked;
  var rows='';
  for(var i=0;i<HIST.stageNames.length;i++){
    var cells='',changed=false;
    for(var j=0;j<names.length;j++){
      var n=names[j];
      var cs=cur.diffs[n]&&cur.diffs[n].stages[i];
      var bs=base.diffs[n]&&base.diffs[n].stages[i];
      if(!cs){cells+='<td>—</td>';continue;}
      if(bs&&Math.abs(cs.w-bs.w)>=0.05)changed=true;
      var baseTxt=bs?bs.w.toFixed(1)+'%':'—';
      var dv=bs?delta(cs.w,bs.w):'';
      if(bs&&Math.abs(cs.w-bs.w)<0.05)dv=''; // 无变化时不显示 0.0 噪音
      cells+='<td class="baseline-cell">'+(bs?esc(baseTxt)+dv:'—')+'</td>';
    }
    if(onlyChanged&&!changed)continue;
    rows+='<tr><td>'+(i+1)+'</td><td>'+esc(HIST.stageNames[i])+'</td>'+cells+'</tr>';
  }
  t.querySelector('tbody').innerHTML=rows||'<tr><td colspan="'+(2+names.length)+'">与该快照逐关胜率完全一致</td></tr>';
  if(window.makeSortable)window.makeSortable(t);
}
function renderHistory(){
  var runs=selectedRuns();
  renderTrend(runs);
  var sel=document.getElementById('baseSel');
  var prev=sel.value;
  sel.innerHTML=runs.map(function(r){return '<option value="'+esc(r.id)+'">'+esc(r.label)+'</option>';}).join('');
  if(runs.length===0){sel.innerHTML='<option value="">（未选择）</option>';sel.value='';}
  else if(prev&&runs.some(function(r){return r.id===prev;})){sel.value=prev;}
  else{sel.value=runs[0].id;}
  renderStageDelta();
  if(window.makeSortable)window.makeSortable(document.getElementById('trendTable'));
}
if(HIST.snapshots.length){
  document.querySelectorAll('.snapChk').forEach(function(c){c.addEventListener('change',renderHistory);});
  renderHistory();
}
</script>
</body></html>`
}

// ===================== Rule AI 满池仿真（eval-course-ckpt JSONL） =====================
//
// 满池口径（tmp/rule-ai-pool-history.md）：
//   bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/classic35.jsonc \
//     --policy rule --games 2100 --seed0 43895720 --jobs 8 --out tmp/rule-hard-<tag>.jsonl
// 每局一行 EvalCourseRow（tools/sim/eval-course-ckpt-worker.ts）。本模块只声明用到的字段，
// 不 import 那个带 main() 的入口；调用方把 rows 直接传进来即可（结构子类型，无需转换）。

/** `EvalCourseRow` 中被报告使用的字段子集（全部可选，旧 bundle 的行也能渲染）。 */
export interface RuleGameRow {
  id?: number
  /** 关卡 id（满池约定 `2000 + stageLocal`）；缺席时按 `id % stageCount` 推导。 */
  stageId?: number
  stageName?: string
  seed?: number
  outcome?: string
  win?: boolean
  cleared?: boolean
  ticks?: number
  kills?: number
  /** 命中敌车数（row.enemyHits）。 */
  enemyHits?: number
  /** 玩家实弹发数（row.playerShots）。 */
  playerShots?: number
  /** 玩家受击数：死亡 + 星盾消耗（row.playerHits）。 */
  playerHits?: number
  playerDamageTaken?: number
  powerUpsCollected?: number
  /** 场上道具掉落总数（拾取率分母；旧行可缺）。 */
  powerUpsSpawned?: number
  /** 终局基地是否存活（0/1；缺席 ≠ 被毁）。 */
  baseAlive?: number
  lives?: number
  /** godai-score（tools/eval/godai-score.ts scoreRun）单局复合分 [0,1]。 */
  score?: number
  /** 玩家坦克被击毁次数（真实死亡事件；旧行缺席时用 START_LIVES−lives 近似，受 tank 加命影响）。 */
  playerDeaths?: number
}

export interface RulePoolMeta {
  label?: string
  /** 产生该池的代码版本（git short hash），仅用于报告标注。 */
  commit?: string
  course?: string
  policy?: string
  difficulty?: string
  seed0?: number
  /** 课程关卡数；缺席时从 `stageId - 2000` 推导。 */
  stageCount?: number
  maxTicks?: number
  source?: string
  generatedAt?: string
  /** 复现命令（仅展示用）。 */
  command?: string
  /** 基线池（上一次满池 JSONL）；给出即渲染翻转对比。 */
  baseline?: readonly RuleGameRow[]
  baselineLabel?: string
  baselineSource?: string
}

export interface RuleStageAgg {
  index: number
  name: string
  games: number
  wins: number
  kills: number
  hits: number
  shots: number
  beHits: number
  damage: number
  pickups: number
  /** 道具掉落总数（powerUpsSpawned 求和；旧行缺字段不计入分母）。 */
  spawnSum: number
  /** 有 powerUpsSpawned 字段的局数（< games 时该关拾取率按已知子集计）。 */
  spawnKnown: number
  scoreSum: number
  deaths: number
  ticksSum: number
  timeouts: number
  /** outcome=gameover 总数（= 拆家 + 命尽，有 baseAlive 列时）。 */
  gameovers: number
  /** baseAlive=0：基地被打掉（拆家）。 */
  baseDown: number
  /** outcome=gameover 且 baseAlive=1：命数耗尽但基地尚在（命尽）。 */
  lifeLoss: number
}

export type RulePoolTotals = Omit<RuleStageAgg, 'index' | 'name'>

export interface RulePoolAgg {
  stages: RuleStageAgg[]
  totals: RulePoolTotals
  /** 不同种子数（无 seed 列时退化为单关最大局数）。 */
  seeds: number
  stageCount: number
}

/** 基线 vs 本次的逐局胜负翻转（按 id 配对）。 */
export interface RuleFlip {
  id: number
  stageIndex: number
  stageName: string
  seed: number
  kind: 'lost' | 'gained'
  refOutcome: string
  curOutcome: string
  refTicks: number
  curTicks: number
  refKills: number
  curKills: number
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function rowOrderId(r: RuleGameRow, order: number): number {
  return typeof r.id === 'number' && Number.isInteger(r.id) ? r.id : order
}

function deriveStageCount(rows: readonly RuleGameRow[], meta: RulePoolMeta): number {
  let derived = 0
  for (const r of rows) {
    if (typeof r.stageId === 'number' && Number.isInteger(r.stageId) && r.stageId >= 2000) {
      derived = Math.max(derived, r.stageId - 2000 + 1)
    }
  }
  if (meta.stageCount && meta.stageCount > 0) return Math.max(meta.stageCount, derived)
  if (derived > 0) return derived
  const names = new Set<string>()
  for (const r of rows) if (r.stageName) names.add(r.stageName)
  return Math.max(1, names.size)
}

function stageIndexOf(r: RuleGameRow, order: number, stageCount: number): number {
  if (typeof r.stageId === 'number' && Number.isInteger(r.stageId) && r.stageId >= 2000) {
    return r.stageId - 2000
  }
  if (stageCount > 0) {
    const i = rowOrderId(r, order) % stageCount
    return i >= 0 ? i : i + stageCount
  }
  return 0
}

function emptyTotals(): RulePoolTotals {
  return {
    games: 0,
    wins: 0,
    kills: 0,
    hits: 0,
    shots: 0,
    beHits: 0,
    damage: 0,
    pickups: 0,
    spawnSum: 0,
    spawnKnown: 0,
    scoreSum: 0,
    deaths: 0,
    ticksSum: 0,
    timeouts: 0,
    gameovers: 0,
    baseDown: 0,
    lifeLoss: 0,
  }
}

/** 按关聚合一个满池（确定性的纯函数；行顺序无关，只与 id/stageId 有关）。 */
export function aggregateRulePool(
  rows: readonly RuleGameRow[],
  meta: RulePoolMeta = {},
): RulePoolAgg {
  const stageCount = deriveStageCount(rows, meta)
  const byStage = new Map<number, RuleStageAgg>()
  const seeds = new Set<number>()
  rows.forEach((r, order) => {
    const idx = stageIndexOf(r, order, stageCount)
    let s = byStage.get(idx)
    if (!s) {
      s = { index: idx, name: r.stageName ?? `第 ${idx + 1} 关`, ...emptyTotals() }
      byStage.set(idx, s)
    } else if (r.stageName) {
      s.name = r.stageName
    }
    s.games++
    if (r.win === true) s.wins++
    s.kills += num(r.kills)
    s.hits += num(r.enemyHits)
    s.shots += num(r.playerShots)
    s.beHits += num(r.playerHits)
    s.damage += num(r.playerDamageTaken)
    s.pickups += num(r.powerUpsCollected)
    if (r.powerUpsSpawned !== undefined) {
      s.spawnSum += num(r.powerUpsSpawned)
      s.spawnKnown++
    }
    s.scoreSum += num(r.score)
    // 死亡数优先取真实死亡事件（playerDeaths）；旧行缺席才用 START_LIVES-终局 lives
    // 近似——后者会把 tank 道具加的额外命误算成「没死」，不可靠。
    if (r.playerDeaths !== undefined) {
      s.deaths += Math.max(0, num(r.playerDeaths))
    } else {
      s.deaths += Math.max(0, START_LIVES - num(r.lives))
    }
    s.ticksSum += num(r.ticks)
    if (r.outcome === 'max_ticks') s.timeouts++
    if (r.outcome === 'gameover') {
      s.gameovers++
      if (r.baseAlive === 1) s.lifeLoss++
    }
    if (r.baseAlive === 0) s.baseDown++
    if (typeof r.seed === 'number') seeds.add(r.seed)
  })
  const stages = [...byStage.values()].sort((a, b) => a.index - b.index)
  const totals = emptyTotals()
  for (const s of stages) {
    totals.games += s.games
    totals.wins += s.wins
    totals.kills += s.kills
    totals.hits += s.hits
    totals.shots += s.shots
    totals.beHits += s.beHits
    totals.damage += s.damage
    totals.pickups += s.pickups
    totals.spawnSum += s.spawnSum
    totals.spawnKnown += s.spawnKnown
    totals.scoreSum += s.scoreSum
    totals.deaths += s.deaths
    totals.ticksSum += s.ticksSum
    totals.timeouts += s.timeouts
    totals.gameovers += s.gameovers
    totals.baseDown += s.baseDown
    totals.lifeLoss += s.lifeLoss
  }
  const seedCount = seeds.size > 0 ? seeds.size : Math.max(0, ...stages.map((s) => s.games))
  return { stages, totals, seeds: seedCount, stageCount }
}

/** 基线 vs 本次的翻转局（lost = 基线胜→本次负，gained = 基线负→本次胜）。 */
export function diffRulePools(
  rows: readonly RuleGameRow[],
  baseline: readonly RuleGameRow[],
  stageCount: number,
): RuleFlip[] {
  const baseById = new Map<number, RuleGameRow>()
  baseline.forEach((r, i) => baseById.set(rowOrderId(r, i), r))
  const flips: RuleFlip[] = []
  rows.forEach((cur, i) => {
    const id = rowOrderId(cur, i)
    const ref = baseById.get(id)
    if (!ref) return
    const rw = ref.win === true
    const cw = cur.win === true
    if (rw === cw) return
    const idx = stageIndexOf(cur, i, stageCount)
    flips.push({
      id,
      stageIndex: idx,
      stageName: cur.stageName ?? ref.stageName ?? `第 ${idx + 1} 关`,
      seed: cur.seed ?? ref.seed ?? 0,
      kind: rw && !cw ? 'lost' : 'gained',
      refOutcome: ref.outcome ?? '-',
      curOutcome: cur.outcome ?? '-',
      refTicks: num(ref.ticks),
      curTicks: num(cur.ticks),
      refKills: num(ref.kills),
      curKills: num(cur.kills),
    })
  })
  flips.sort((a, b) => (a.kind === b.kind ? a.id - b.id : a.kind === 'lost' ? -1 : 1))
  return flips
}

/** 解析 eval-course-ckpt 的 JSONL（每局一行）；空行忽略，坏行抛错（调用方决定口径）。 */
export function parseRulePoolJsonl(text: string): RuleGameRow[] {
  const out: RuleGameRow[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    out.push(JSON.parse(line) as RuleGameRow)
  }
  return out
}

/** 平均时长（秒）：tick × TICK_MS / 1000。 */
function secs(ticksSum: number, games: number): string {
  return (((ticksSum / Math.max(1, games)) * TICK_MS) / 1000).toFixed(1)
}

/** 总体概览格子的 Δ：正向绿(up)、负向红(down)、基本持平灰(flat)。 */
function metricDelta(
  now: number,
  was: number,
  lowerBetter: boolean,
  digits = 1,
  suffix = '',
): string {
  const d = now - was
  const good = lowerBetter ? d < 0 : d > 0
  const cls = Math.abs(d) < 0.05 ? 'flat' : good ? 'up' : 'down'
  return `<span class="${cls}">${d > 0 ? '+' : ''}${d.toFixed(digits)}${suffix}</span>`
}

function deltaSpan(now: number, was: number, digits = 1, suffix = ''): string {
  const d = now - was
  const cls = Math.abs(d) < 0.05 ? 'flat' : d > 0 ? 'up' : 'down'
  return `<span class="${cls}">${d > 0 ? '+' : ''}${d.toFixed(digits)}${suffix}</span>`
}

/**
 * 单局录像导出命令：与满池 worker 同一条 `runEvalOne` 链路（export-eval-game，
 * `--replay` 录制整局输入）；`--stage` 为 0-based 关序。缺省 difficulty=max-ticks
 * 即 classic35 口径（hard / 36000）。
 *
 * 必须带 `--course <name>`：满池 worker 以 `loadIndex=0`（world.stageIndex=0）
 * 调 runEvalOne；若导出命令只给 `--stage <stageIndex>`，export-eval-game 会走
 * STAGES[stageIndex] 并把 `world.stageIndex=stageIndex`，经 killScore 的
 * levelFactor(1.05^(stageIndex+1)) → 分数里程碑掉落分叉，导致复现结果与满池
 * 不符（例如 Battlement seed43895761 满池 gameover t3691，不带 --course 复现
 * 成 stage_clear t5359）。带 --course 后按课程解码 + loadIndex=0，逐字节等价。
 */
function replayExportCommand(
  stageIndex: number,
  seed: number,
  difficulty: string,
  course?: string,
): string {
  return [
    'bun tools/sim/export-eval-game.ts',
    '--policy rule',
    ...(course ? [`--course ${course}`] : []),
    `--stage ${stageIndex}`,
    `--seed ${seed}`,
    `--difficulty ${difficulty}`,
    '--replay reports/replays',
  ].join(' ')
}

/**
 * 导出某关全部败局 replay 的命令（供「逐关表现」表复制）。用当前报告的数据源
 * jsonl + 课程/难度，执行后在该关败局目录生成 .replay。
 */
function stageLossesExportCommand(
  stageIndex: number,
  difficulty: string,
  course: string | undefined,
  source: string | undefined,
  commit: string | undefined,
): string {
  return [
    'bun tools/sim/export-stage-losses.ts',
    `--jsonl ${source ?? '<cur.jsonl>'}`,
    ...(course ? [`--course ${course}`] : []),
    `--stage ${stageIndex}`,
    `--difficulty ${difficulty}`,
    // 直接落在 reports/replays/，不建子目录。
    '--out reports/replays',
    // 数据来源 commit（有则带上，用于「败局转胜局」时提示恢复哪个提交复现）。
    ...(commit ? [`--commit ${commit}`] : []),
  ].join(' ')
}

/**
 * Rule AI 满池仿真 HTML 报告。`rows` 为本次仿真的全部 JSONL 行；`meta.baseline`
 * 给出时追加「基线对比」卡片（逐局翻转 + 总体指标 Δ），这是 Rule AI 每次改动的
 * 标准验收读数（docs/rule-ai-decisions.md §1）。
 */
export function buildRulePoolHtml(rows: readonly RuleGameRow[], meta: RulePoolMeta = {}): string {
  const agg = aggregateRulePool(rows, meta)
  const t = agg.totals
  const at = fmtTime(meta.generatedAt ?? new Date().toISOString())
  const baseline = meta.baseline ?? []
  const baseAgg = baseline.length > 0 ? aggregateRulePool(baseline, meta) : null
  const flips = baseAgg ? diffRulePools(rows, baseline, agg.stageCount) : []
  const lost = flips.filter((f) => f.kind === 'lost').length
  const gained = flips.length - lost
  const net = gained - lost

  const scopeParts = [
    meta.commit ? `commit ${escHtml(meta.commit)}` : '',
    meta.course ? `课程 ${escHtml(meta.course)}` : '',
    `策略 ${escHtml(meta.policy ?? 'rule')}`,
    meta.difficulty ? `难度 ${escHtml(meta.difficulty)}` : '',
    meta.seed0 !== undefined ? `seed0 ${meta.seed0}` : '',
    `${agg.stageCount} 关 × ${agg.seeds} 种子 = ${t.games} 局`,
    meta.source ? `数据 ${escHtml(meta.source)}` : '',
    `生成于 ${at}`,
  ].filter(Boolean)

  const stats: Array<{ label: string; value: string; title?: string }> = [
    { label: '胜局', value: `${t.wins}/${t.games}（${pct(t.wins, t.games).toFixed(1)}%）` },
    { label: '平均击杀', value: mean(t.kills, t.games).toFixed(2) },
    { label: '开火', value: String(Math.round(t.shots)) },
    { label: '命中（敌）', value: `${Math.round(t.hits)}（${pct(t.hits, t.shots).toFixed(1)}%）` },
    { label: '受击（玩家）', value: mean(t.beHits, t.games).toFixed(2) },
    { label: '承伤', value: String(Math.round(t.damage)) },
    { label: '平均时长', value: `${secs(t.ticksSum, t.games)}s` },
    { label: '超时', value: String(t.timeouts), title: 'outcome=max_ticks' },
    {
      label: '命尽',
      value: String(t.lifeLoss),
      title: 'outcome=gameover 且 baseAlive=1：命数耗尽，基地尚在',
    },
    { label: '拆家', value: String(t.baseDown), title: 'baseAlive=0：基地被打掉' },
  ]

  // 「总体概览」每格相对基线的 Δ（有基线才显示）。lowerBetter=true 表示下降是好事。
  const bt = baseAgg?.totals
  const overviewDelta = (label: string): string => {
    if (!bt) return ''
    switch (label) {
      case '胜局':
        return metricDelta(pct(t.wins, t.games), pct(bt.wins, bt.games), false, 1, 'pp')
      case '平均击杀':
        return metricDelta(mean(t.kills, t.games), mean(bt.kills, bt.games), false, 2)
      case '开火':
        return `<span style="color:var(--muted)">${
          t.shots - bt.shots >= 0 ? '+' : ''
        }${Math.round(t.shots - bt.shots)}</span>`
      case '命中（敌）':
        return metricDelta(pct(t.hits, t.shots), pct(bt.hits, bt.shots), false, 1, 'pp')
      case '受击（玩家）':
        return metricDelta(mean(t.beHits, t.games), mean(bt.beHits, bt.games), true, 2)
      case '承伤':
        return metricDelta(t.damage, bt.damage, true, 0)
      case '平均时长':
        return metricDelta(
          Number(secs(t.ticksSum, t.games)),
          Number(secs(bt.ticksSum, bt.games)),
          true,
          1,
          's',
        )
      case '超时':
        return metricDelta(t.timeouts, bt.timeouts, true, 0)
      case '命尽':
        return metricDelta(t.lifeLoss, bt.lifeLoss, true, 0)
      case '拆家':
        return metricDelta(t.baseDown, bt.baseDown, true, 0)
      default:
        return ''
    }
  }

  const baseCmp = baseAgg
    ? `<h3 style="font-size:14px;margin:14px 0 6px">对基线指标（${escHtml(meta.baselineLabel || '基线')}）</h3>
    <table><thead><tr><th>指标</th><th>本次</th><th>基线</th><th>Δ</th></tr></thead><tbody>
      <tr><td>胜率</td><td>${pct(t.wins, t.games).toFixed(1)}%</td><td>${pct(baseAgg.totals.wins, baseAgg.totals.games).toFixed(1)}%</td><td>${deltaSpan(pct(t.wins, t.games), pct(baseAgg.totals.wins, baseAgg.totals.games), 1, 'pp')}</td></tr>
      <tr><td>平均击杀</td><td>${mean(t.kills, t.games).toFixed(2)}</td><td>${mean(baseAgg.totals.kills, baseAgg.totals.games).toFixed(2)}</td><td>${deltaSpan(mean(t.kills, t.games), mean(baseAgg.totals.kills, baseAgg.totals.games), 2)}</td></tr>
      <tr><td>命中率</td><td>${pct(t.hits, t.shots).toFixed(1)}%</td><td>${pct(baseAgg.totals.hits, baseAgg.totals.shots).toFixed(1)}%</td><td>${deltaSpan(pct(t.hits, t.shots), pct(baseAgg.totals.hits, baseAgg.totals.shots), 1, 'pp')}</td></tr>
      <tr><td>平均承伤</td><td>${mean(t.damage, t.games).toFixed(1)}</td><td>${mean(baseAgg.totals.damage, baseAgg.totals.games).toFixed(1)}</td><td>${deltaSpan(mean(t.damage, t.games), mean(baseAgg.totals.damage, baseAgg.totals.games), 1)}</td></tr>
      <tr><td>平均时长</td><td>${secs(t.ticksSum, t.games)}s</td><td>${secs(baseAgg.totals.ticksSum, baseAgg.totals.games)}s</td><td>${deltaSpan(Number(secs(t.ticksSum, t.games)), Number(secs(baseAgg.totals.ticksSum, baseAgg.totals.games)), 1, 's')}</td></tr>
    </tbody></table>`
    : ''

  const stageRows = agg.stages
    .map((s) => {
      const losses = s.games - s.wins
      const lossCmd = stageLossesExportCommand(
        s.index,
        meta.difficulty ?? 'hard',
        meta.course,
        meta.source,
        meta.commit,
      )
      const lossCell =
        losses > 0
          ? `<button class="copyCmd" data-cmd="${escHtml(lossCmd)}" title="${escHtml(lossCmd)}">复制（${losses}）</button>`
          : '—'
      // 逐关指标相对基线的 Δ（无基线则不显示）；越高越好之外按 lowerBetter 着色。
      const b = baseAgg?.stages[s.index]
      const neutralDelta = (d: number, digits = 0): string =>
        `<span style="color:var(--muted)">${d > 0 ? '+' : ''}${d.toFixed(digits)}</span>`
      const cell = (val: string, d: string, sortKey?: number | string) =>
        `<td${sortKey !== undefined && sortKey !== '' ? ` data-sort="${escHtml(String(sortKey))}"` : ''}>${val}${
          b && d ? `<div class="cD">Δ ${d}</div>` : ''
        }</td>`
      const winPct = pct(s.wins, s.games)
      const baseWinPct = b ? pct(b.wins, b.games) : 0
      const hitPct = pct(s.hits, s.shots)
      const baseHitPct = b ? pct(b.hits, b.shots) : 0
      return `<tr><td>${s.index + 1}</td><td>${escHtml(s.name)}</td>${cell(
        String(s.games),
        b ? neutralDelta(s.games - b.games) : '',
      )}${cell(
        `${winPct.toFixed(1)}%`,
        b ? metricDelta(winPct, baseWinPct, false, 1, 'pp') : '',
      )}${cell(
        s.games > 0 ? (s.scoreSum / s.games).toFixed(3) : '—',
        b && b.games > 0 ? metricDelta(s.scoreSum / s.games, b.scoreSum / b.games, false, 3) : '',
      )}${cell(
        mean(s.kills, s.games).toFixed(2),
        b ? metricDelta(mean(s.kills, s.games), mean(b.kills, b.games), false, 2) : '',
      )}${cell(
        `${Math.round(s.hits)}/${Math.round(s.shots)}`,
        b ? neutralDelta(s.hits - b.hits) : '',
      )}${cell(
        `${hitPct.toFixed(1)}%`,
        b ? metricDelta(hitPct, baseHitPct, false, 1, 'pp') : '',
      )}${cell(
        String(Math.round(s.damage)),
        b ? metricDelta(s.damage, b.damage, true, 0) : '',
      )}${cell(String(s.deaths), b ? metricDelta(s.deaths, b.deaths, true, 0) : '')}${cell(
        s.spawnSum > 0
          ? `${Math.round(s.pickups)}/${Math.round(s.spawnSum)}（${pct(s.pickups, s.spawnSum).toFixed(1)}%）`
          : '—',
        b && s.spawnSum > 0 && b.spawnSum > 0
          ? metricDelta(pct(s.pickups, s.spawnSum), pct(b.pickups, b.spawnSum), false, 1, 'pp')
          : '',
        // 排序键 = 拾取率（%）：显示文本以「拾取数/」开头，直接 parseFloat 会误按拾取数排。
        s.spawnSum > 0 ? +pct(s.pickups, s.spawnSum).toFixed(2) : '',
      )}${cell(
        secs(s.ticksSum, s.games),
        b
          ? metricDelta(
              Number(secs(s.ticksSum, s.games)),
              Number(secs(b.ticksSum, b.games)),
              true,
              1,
              's',
            )
          : '',
      )}${cell(String(s.timeouts), b ? metricDelta(s.timeouts, b.timeouts, true, 0) : '')}${cell(
        String(s.lifeLoss),
        b ? metricDelta(s.lifeLoss, b.lifeLoss, true, 0) : '',
      )}${cell(String(s.baseDown), b ? metricDelta(s.baseDown, b.baseDown, true, 0) : '')}${cell(
        lossCell,
        '',
      )}</tr>`
    })
    .join('')

  const difficulty = meta.difficulty ?? 'hard'
  const flipSection = baseAgg
    ? `<div class="card" id="sec-flips">
  <h2>基线对比（逐局翻转）</h2>
  <p class="sub" style="margin-bottom:10px">基线：${escHtml(meta.baselineLabel || '未命名')}（${baseAgg.totals.games} 局${meta.baselineSource ? ` ｜ ${escHtml(meta.baselineSource)}` : ''}）｜
    负翻转 <b class="down">${lost}</b>（基线胜→本次负）｜ 新胜 <b class="up">${gained}</b>（基线负→本次胜）｜ 净 <b class="${net > 0 ? 'up' : net < 0 ? 'down' : 'flat'}">${net > 0 ? '+' : ''}${net}</b></p>
  ${baseCmp}
  <table id="flipTable"><thead><tr><th>局 id</th><th>关 #</th><th>关名</th><th>seed</th><th>翻转</th><th>基线</th><th>本次</th><th>Δ 拍</th><th>Δ 杀</th><th>导出录像命令</th></tr></thead>
  <tbody>${flips
    .map((f) => {
      const dt = f.curTicks - f.refTicks
      const dk = f.curKills - f.refKills
      const cmd = replayExportCommand(f.stageIndex, f.seed, difficulty, meta.course)
      return `<tr><td>${f.id}</td><td>${f.stageIndex + 1}</td><td>${escHtml(f.stageName)}</td><td>${f.seed}</td>
        <td><span class="badge ${f.kind}">${f.kind === 'lost' ? '负翻转' : '新胜'}</span></td>
        <td>${escHtml(f.refOutcome)}</td><td>${escHtml(f.curOutcome)}</td>
        <td class="${dt > 0 ? 'down' : dt < 0 ? 'up' : 'flat'}">${dt > 0 ? '+' : ''}${dt}</td>
        <td class="${dk > 0 ? 'up' : dk < 0 ? 'down' : 'flat'}">${dk > 0 ? '+' : ''}${dk}</td>
        <td><button class="copyCmd" data-cmd="${escHtml(cmd)}" title="${escHtml(cmd)}">复制</button></td></tr>`
    })
    .join('')}</tbody></table>
  ${flips.length === 0 ? '<p class="hint">两池逐局胜负完全一致。</p>' : ''}
</div>`
    : ''

  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rule AI 满池仿真报告</title>
<style>
${reportCss(5)}
.stat{background:#f8fafc;border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.statV{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}
.statL{color:var(--muted);font-size:12px;margin-top:2px}
.statD{font-size:12px;margin-top:4px;font-variant-numeric:tabular-nums;white-space:nowrap}
.statD .up{color:#15803d;font-weight:600}
.statD .down{color:#b91c1c;font-weight:600}
.statD .flat{color:var(--muted)}
.cD{font-size:11px;color:var(--muted);margin-top:2px;font-variant-numeric:tabular-nums;white-space:nowrap}
.cD .up{color:#15803d;font-weight:600}
.cD .down{color:#b91c1c;font-weight:600}
.badge{display:inline-block;border-radius:4px;padding:0 6px;font-size:12px;font-weight:600;white-space:nowrap}
.badge.lost{background:#fee2e2;color:#b91c1c}
.badge.gained{background:#dcfce7;color:#15803d}
</style></head><body>
<h1>Rule AI 满池仿真报告${meta.label ? ` — ${escHtml(meta.label)}` : ''}</h1>
<p class="sub">${scopeParts.join(' ｜ ')}</p>

${meta.command ? `<div class="card"><div class="cmd">${escHtml(meta.command)}</div></div>` : ''}

<div class="card" id="sec-overview">
  <h2>总体概览</h2>
  <div class="grid">${stats
    .map((s) => {
      const d = overviewDelta(s.label)
      return `<div class="stat"${s.title ? ` title="${escHtml(s.title)}"` : ''}><div class="statV">${s.value}</div><div class="statL">${s.label}</div>${
        d ? `<div class="statD">Δ ${d}</div>` : ''
      }</div>`
    })
    .join('')}</div>
</div>

<div class="card" id="sec-stages">
  <h2>逐关表现（按关排序，点表头可排序）</h2>
  <table><thead><tr><th>关 #</th><th>关名</th><th>局数</th><th>胜率</th><th title="单局 godai-score（tools/eval/godai-score.ts scoreRun）的均值">得分</th><th>击杀</th><th>命中/开火</th><th>命中率</th><th>承伤</th><th title="玩家坦克被击毁次数（真实死亡事件；旧数据缺字段时用 START_LIVES − 终局 lives 近似，会忽略 tank 道具加命）">死亡数</th><th title="道具拾取数 / 场上掉落总数（拾取率）；点表头按拾取率排序">道具</th><th>平均秒</th><th title="outcome=max_ticks">超时</th><th title="outcome=gameover 且 baseAlive=1：命数耗尽、基地尚在">命尽</th><th title="baseAlive=0：基地被打掉">拆家</th><th title="点击复制命令，可导出本关全部败局 replay">导出败局replay</th></tr></thead>
  <tbody>${stageRows || '<tr><td colspan="13">无数据</td></tr>'}</tbody></table>
  <p class="hint">口径：每局 = 课程一关 × 一种子；「命中」= 玩家子弹命中敌车数，「受击」= 玩家受击（死亡 + 星盾消耗）；终局三类互斥——「超时」= max_ticks，「命尽」= gameover 且基地尚在（baseAlive=1），「拆家」= 基地被打掉（baseAlive=0）。有 baseAlive 列时：胜局 + 超时 + 命尽 + 拆家 = 局数。<br>
  「导出败局replay」按钮点击后把命令复制到剪贴板（括号内为败局数，含超时/命尽/拆家），在仓库根目录执行即用<b>当前代码</b>重跑该关全部败局种子并直接导出到 <code>reports/replays/</code>（不建子目录）；按池记录的败局逐局全量导出（不做二次过滤）：即使当前代码复现出通关也会照导。报告头部标注了数据对应的 commit。</p>
</div>

${flipSection}
<script>
${SORTABLE_JS}
${COPY_CMD_JS}
</script>
</body></html>`
}

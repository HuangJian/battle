/**
 * report-html-rule-pool.test.ts ↔ tools/sim/report-html.ts（Rule AI 满池分支）
 *
 * 覆盖 Rule AI 2100 局报告的纯逻辑：JSONL 解析、按关聚合、基线逐局翻转、
 * HTML 渲染标记与转义。数据形状与 eval-course-ckpt-worker 的 EvalCourseRow 对齐
 * （见该文件字段注释），但不 import 那个带 main() 的入口。
 */
import { describe, expect, it } from 'bun:test'
import { STAGES } from '../../src/config/stages'
import {
  aggregateRulePool,
  buildHtml,
  buildRulePoolHtml,
  diffRulePools,
  parseRulePoolJsonl,
  type DiffAgg,
  type RuleGameRow,
} from '../../tools/sim/report-html'

function row(p: Partial<RuleGameRow> & { id: number }): RuleGameRow {
  return {
    outcome: 'stage_clear',
    win: true,
    cleared: true,
    ticks: 0,
    kills: 0,
    enemyHits: 0,
    playerShots: 0,
    playerHits: 0,
    playerDamageTaken: 0,
    powerUpsCollected: 0,
    baseAlive: 1,
    lives: 3,
    score: 0.6,
    seed: 0,
    ...p,
  }
}

/** 2 关 × 2 种子 = 4 局的确定性小池。 */
const POOL: RuleGameRow[] = [
  row({
    id: 0,
    stageId: 2000,
    stageName: 'Alpha',
    seed: 1,
    ticks: 1000,
    kills: 20,
    enemyHits: 50,
    playerShots: 100,
    playerHits: 3,
    playerDamageTaken: 300,
    // 真实死亡事件（不受 tank 加命影响）：lives=3 但死过 2 次。
    playerDeaths: 2,
    powerUpsCollected: 2,
    powerUpsSpawned: 4,
  }),
  row({
    id: 1,
    stageId: 2001,
    stageName: 'Beta',
    seed: 1,
    outcome: 'max_ticks',
    win: false,
    cleared: false,
    ticks: 2000,
    kills: 5,
    enemyHits: 10,
    playerShots: 40,
    playerHits: 1,
    playerDamageTaken: 100,
    lives: 0,
    playerDeaths: 3,
    powerUpsCollected: 0,
    powerUpsSpawned: 4,
  }),
  row({
    id: 2,
    stageId: 2000,
    stageName: 'Alpha',
    seed: 2,
    ticks: 1200,
    kills: 18,
    enemyHits: 40,
    playerShots: 80,
    playerHits: 2,
    playerDamageTaken: 200,
    baseAlive: 0,
    playerDeaths: 0,
    powerUpsCollected: 1,
    powerUpsSpawned: 4,
  }),
  row({
    id: 3,
    stageId: 2001,
    stageName: 'Beta',
    seed: 2,
    ticks: 900,
    kills: 20,
    enemyHits: 60,
    playerShots: 120,
    playerHits: 0,
    playerDamageTaken: 0,
    lives: 2,
    playerDeaths: 1,
    powerUpsCollected: 3,
    powerUpsSpawned: 4,
  }),
]

describe('parseRulePoolJsonl', () => {
  it('逐行解析，空行/CRLF 容忍', () => {
    const text = `${JSON.stringify(POOL[0])}\n\n${JSON.stringify(POOL[1])}\r\n`
    const rows = parseRulePoolJsonl(text)
    expect(rows).toHaveLength(2)
    expect(rows[0]?.id).toBe(0)
    expect(rows[1]?.outcome).toBe('max_ticks')
  })

  it('空文本得到空数组', () => {
    expect(parseRulePoolJsonl('')).toEqual([])
    expect(parseRulePoolJsonl('\n \n')).toEqual([])
  })
})

describe('aggregateRulePool', () => {
  it('总计与逐关聚合（含种子数、超时、基地毁）', () => {
    const agg = aggregateRulePool(POOL)
    expect(agg.stageCount).toBe(2)
    expect(agg.seeds).toBe(2)
    expect(agg.totals).toMatchObject({
      games: 4,
      wins: 3,
      kills: 63,
      hits: 160,
      shots: 340,
      beHits: 6,
      damage: 600,
      ticksSum: 5100,
      timeouts: 1,
      gameovers: 0,
      baseDown: 1,
      lifeLoss: 0,
    })
    expect(agg.stages.map((s) => s.name)).toEqual(['Alpha', 'Beta'])
    expect(agg.stages[0]).toMatchObject({ index: 0, games: 2, wins: 2, baseDown: 1, kills: 38 })
    expect(agg.stages[1]).toMatchObject({ index: 1, games: 2, wins: 1, timeouts: 1 })
  })

  it('stageId 缺席时按 id % stageCount 归关，关名缺省为「第 N 关」', () => {
    const rows = [
      row({ id: 0, stageId: undefined, stageName: undefined }),
      row({ id: 1, stageId: undefined, stageName: undefined }),
      row({ id: 2, stageId: undefined, stageName: undefined }),
    ]
    const agg = aggregateRulePool(rows, { stageCount: 3 })
    expect(agg.stageCount).toBe(3)
    expect(agg.stages.map((s) => s.name)).toEqual(['第 1 关', '第 2 关', '第 3 关'])
    expect(agg.totals.games).toBe(3)
  })

  it('baseAlive 缺席不计入基地毁', () => {
    const rows = [row({ id: 0, baseAlive: undefined }), row({ id: 1, baseAlive: 1 })]
    expect(aggregateRulePool(rows).totals.baseDown).toBe(0)
  })

  it('终局三分类互斥：拆家（baseAlive=0）/ 命尽（gameover 且基地尚在）/ 超时', () => {
    const rows = [
      row({ id: 0, outcome: 'gameover', win: false, cleared: false, baseAlive: 0 }),
      row({ id: 1, outcome: 'gameover', win: false, cleared: false, baseAlive: 1 }),
      row({ id: 2, outcome: 'max_ticks', win: false, cleared: false, baseAlive: 1 }),
      row({ id: 3, outcome: 'stage_clear', win: true, baseAlive: 1 }),
    ]
    const t = aggregateRulePool(rows).totals
    expect(t.baseDown).toBe(1) // 拆家
    expect(t.lifeLoss).toBe(1) // 命尽
    expect(t.timeouts).toBe(1)
    expect(t.gameovers).toBe(2) // = 拆家 + 命尽
    expect(t.wins + t.timeouts + t.lifeLoss + t.baseDown).toBe(t.games)
  })
})

describe('diffRulePools', () => {
  it('按 id 配对，分出 lost / gained，lost 在前', () => {
    const baseline = POOL.map((r) =>
      r.id === 1
        ? { ...r, win: true, outcome: 'stage_clear' }
        : r.id === 2
          ? { ...r, win: false, outcome: 'gameover' }
          : r,
    )
    const flips = diffRulePools(POOL, baseline, 2)
    expect(flips.map((f) => [f.id, f.kind])).toEqual([
      [1, 'lost'],
      [2, 'gained'],
    ])
    expect(flips[0]).toMatchObject({
      stageIndex: 1,
      stageName: 'Beta',
      seed: 1,
      refOutcome: 'stage_clear',
      curOutcome: 'max_ticks',
    })
  })

  it('基线缺局/多局不影响其余配对', () => {
    const flips = diffRulePools(POOL, [POOL[0]!, POOL[1]!], 2)
    expect(flips).toHaveLength(0)
  })
})

describe('buildRulePoolHtml', () => {
  const meta = {
    label: 'g-test',
    course: 'classic35',
    difficulty: 'hard',
    seed0: 43895720,
    source: 'tmp/rule-hard-test.jsonl',
    generatedAt: '2026-12-22T00:00:00.000Z',
  }

  it('渲染总体概览与逐关表；无基线时不出现翻转区', () => {
    const html = buildRulePoolHtml(POOL, meta)
    expect(html).toContain('Rule AI 满池仿真报告 — g-test')
    expect(html).toContain('2 关 × 2 种子 = 4 局')
    expect(html).toContain('3/4（75.0%）')
    expect(html).toContain('Alpha')
    expect(html).toContain('Beta')
    expect(html).toContain('47.1%') // 命中率 160/340
    expect(html).toContain(
      '<th title="outcome=gameover 且 baseAlive=1：命数耗尽、基地尚在">命尽</th>',
    )
    expect(html).toContain('<th title="baseAlive=0：基地被打掉">拆家</th>')
    // 新增两列：得分（godai-score 均值）在胜率后、死亡数在承伤后。
    expect(html).toContain(
      'title="单局 godai-score（tools/eval/godai-score.ts scoreRun）的均值">得分</th>',
    )
    expect(html).toContain(
      'title="玩家坦克被击毁次数（真实死亡事件；旧数据缺字段时用 START_LIVES − 终局 lives 近似，会忽略 tank 道具加命）">死亡数</th>',
    )
    expect(html).toContain(
      'title="道具拾取数 / 场上掉落总数（拾取率）；点表头按拾取率排序">道具</th>',
    )
    expect(html).toContain('>0.600<') // 每关 score 均值
    // 两关合计都是 3/8 = 37.5%（每行各掉 4、共掉 8）。
    expect(html).toContain('>3/8（37.5%）<')
    // 排序键取拾取率（37.5），不是显示文本的首个数字（拾取数 3）。
    expect(html).toContain('data-sort="37.5"')
    expect(html).toContain('td.dataset.sort!==undefined')
    // 死亡数列取真实事件 playerDeaths：Alpha = 2+0 = 2，Beta = 3+1 = 4。
    expect(html).toContain('<td>4</td>')
    expect(html).toContain('<div class="statL">命尽</div>')
    expect(html).toContain('<div class="statL">拆家</div>')
    // 逐关表新增「导出败局replay」列：有败局的关给复制按钮，无败局的关显示 —。
    expect(html).toContain('导出败局replay</th>')
    expect(html).toContain('复制（1）')
    expect(html).toContain(
      'data-cmd="bun tools/sim/export-stage-losses.ts --jsonl tmp/rule-hard-test.jsonl --course classic35 --stage 1 --difficulty hard --out reports/replays"',
    )
    expect(html).not.toContain('基地毁')
    expect(html).not.toContain('sec-flips')
    expect(html).not.toContain('基线对比')
    // 无基线：逐关表不显示 Δ。
    expect(html).not.toContain('class="cD"')
  })

  it('关名做 HTML 转义', () => {
    const html = buildRulePoolHtml([row({ id: 0, stageId: 2000, stageName: '<img src=x>' })], meta)
    expect(html).toContain('&lt;img src=x&gt;')
    expect(html).not.toContain('<img src=x>')
  })

  it('给出基线时渲染翻转区与指标 Δ', () => {
    // id1 负翻转；id2 / id3 新胜 ⇒ 净 +1
    const baseline = POOL.map((r) => {
      if (r.id === 1) return { ...r, win: true, outcome: 'stage_clear' }
      if (r.id === 2 || r.id === 3) return { ...r, win: false, outcome: 'gameover' }
      return r
    })
    const html = buildRulePoolHtml(POOL, { ...meta, baseline, baselineLabel: 'bf-abc' })
    expect(html).toContain('基线对比（逐局翻转）')
    expect(html).toContain('负翻转 <b class="down">1</b>')
    expect(html).toContain('新胜 <b class="up">2</b>')
    expect(html).toContain('净 <b class="up">+1</b>')
    expect(html).toContain('badge lost')
    expect(html).toContain('badge gained')
    // 末列「导出录像命令」：按钮携带该局的一键复制命令（同 runEvalOne 链路）。
    // 必须带 --course classic35：否则 export-eval-game 走 STAGES[stageIndex] 令
    // world.stageIndex=stageIndex，经 killScore 的 levelFactor 改分数里程碑掉落，
    // 复现结果与满池（loadIndex=0）不符。
    expect(html).toContain('<th>导出录像命令</th>')
    expect(html).toContain(
      'data-cmd="bun tools/sim/export-eval-game.ts --policy rule --course classic35 --stage 1 --seed 1 --difficulty hard --replay reports/replays"',
    )
    expect(html).toContain('navigator.clipboard.writeText')
    // 总体概览：相对基线的 Δ（胜率 +25.0pp 正向绿；超时 +1 负向红）。
    expect(html).toContain('statD')
    expect(html).toContain('class="up">+25.0pp</span>')
    expect(html).toContain('class="down">+1</span>')
    // 逐关表也带 Δ：本夹具基线只改 outcome/win，数值指标全部持平（flat）。
    expect(html).toContain('class="cD"')
    expect(html).toContain('class="flat">')
    // 得分/死亡数也带 Δ（夹具基线未改这两项 ⇒ +0.000 / +0，灰色持平）。
    expect(html).toContain('<div class="cD">Δ <span class="flat">0.000</span></div>')
    expect(html).toContain('<div class="cD">Δ <span class="flat">0</span></div>')
  })

  it('数据源带 commit 时导出命令附带 --commit（败局转胜局提示用）', () => {
    const html = buildRulePoolHtml(POOL, { ...meta, commit: 'd5d4ff24' })
    expect(html).toContain('--difficulty hard --out reports/replays --commit d5d4ff24')
  })

  it('空池不抛错并给出占位', () => {
    const html = buildRulePoolHtml([], meta)
    expect(html).toContain('无数据')
    expect(html).toContain('0/0')
  })
})

describe('buildHtml（既有 God AI 扫描回归）', () => {
  it('共享 CSS/排序 JS 抽取后输出仍完整', () => {
    const stageAgg = { wins: 1, killsSum: 2, baseDestroyed: 0, gameovers: 0, timeouts: 0, total: 2 }
    const aggs: DiffAgg[] = [
      {
        name: 'hard',
        stages: STAGES.map(() => ({ ...stageAgg })),
        wins: STAGES.length,
        killsSum: STAGES.length * 2,
        baseDestroyed: 0,
        gameovers: 0,
        timeouts: 0,
        total: STAGES.length * 2,
        wallMs: 1,
      },
    ]
    const html = buildHtml(aggs, [0], { seedsCount: 2, maxTicks: 36000 }, [], { modeSuffix: '' })
    expect(html).toContain('God AI 胜率扫描报告')
    expect(html).toContain('.grid{display:grid;grid-template-columns:repeat(1,1fr);gap:16px}')
    expect(html).toContain('makeSortable')
    expect(html).toContain('sort-asc')
    expect(html).not.toContain('__GRID_COLS__')
  })
})

/** NodePills.tsx — 节点行（一屏行）：健康/缓慢/离线一眼扫完（缓慢与离线不折叠，用户指令
 *  2026-09-11：慢节点和离线节点不要自动折叠）；仅**停用**默认折叠成计数行。
 *
 *  2026-09-20（docs/dashboard-redesign.md P1）：行结构迁移到 `StatusRow` 原语。
 *  交互同时改进一处：原来「点整行 → chip 换成编辑表单」会让行**在排版里换掉形状**
 *  （宽度跳变、开关位置移动）；现在改为**展开行下方详情**（`aria-expanded` 语义不变），
 *  行本身始终是同一行，开关始终在同一位置。
 *
 *  状态三分（用户指令 2026-09-20：健康度**只由最近完成轮的贡献数**判定，不再看 ping）：
 *    · 健康   — 绿点 ●（贡献 ≥ 节点并发数）
 *    · 缓慢   — 琥珀菱形 ◆（0 < 贡献 < 并发数）
 *    · 离线   — 红方 ■（贡献 0；无池数据 `—` 同判离线）
 *    · 停用   — 灰环 ○「停用」（rl-config enabled=false）— 仍默认折叠
 *
 *  **状态不写字**（用户指令 2026-09-20）：「健康/缓慢/离线」三个词都不上屏——色 + 形 + 行级
 *  修饰（`.tc-row--slow`）已经是三重编码，行里再写一个字只是重复。四档**一视同仁**：行内
 *  只剩该行的两个数（并发 + 最近完成轮贡献），判据一律归悬停（点 title + 元信息 title）。
 *  （中途曾让离线的行内改写判据句，用户 2026-09-20 明确收回：行内只留数。）
 *  贡献数取**最近完成轮**（`server/pool-history` 以训练账本的 `iteration` 事件为完成水位）：
 *  进行中那一轮的半截计数不算数——否则先交活的节点看着健康、还没轮到的看着掉线，而
 *  「这台机器上一轮到底交没交活」才是可用性的直接事实（ping 只是**可达性**）。
 *  本机直跑（local）同口径（它也是一个 rollout 执行面）；`rl.local_slots = 0`（直跑未启用）时
 *  并入「停用」折叠桶，不再占行内位置。
 *  点行就地展开并发编辑；启停是行上的 toggle；冒烟与并发编辑仅本机（局域网只读无点击语义）。
 *
 *  ★ 2026-11-02（用户报障「push worker 节点还是混在了采样节点区域」）：节点按**能力键**分家
 *  （`nodeRole`）——`gpu_push` / `offline_push` 条目与采样节点同住 rl-config `nodes[]`，但它们吃的是
 *  PPO job（单位 = job），一律住下方 PPO 块、用 `PushNodeRow`（身份 + 派发腿徽章 + 并行度 + 启停），
 *  绝不出「最近完成轮贡献（局）」那一列。
 */

import { useEffect, useState } from 'preact/hooks'
import { EPOCH_MULT_CHOICES } from '../../../core/types'
import {
  BRIEF_ALL,
  compactSummary,
  type ContributionBrief,
  nodeHealth,
  type NodeLocalView,
  nodeRole,
  type NodeView,
  type PoolWindowKey,
  type PpoWorkerLiveView,
  WINDOW_OPTIONS,
} from '../../view'
import { SegmentedControl } from '../../components/SegmentedControl'
import { Switch } from '../../components/Switch'
import { StatusRow } from '../../components/StatusRow'
import type { StatusTone } from '../../components/StatusDot'
import { fetchPool } from '../lib/api-client'
import { PpoBrief, PpoWorkerRows, SamplingBrief } from './WorkerContribution'

export interface NodePillsProps {
  nodes: NodeView[]
  /** 本机直跑节点（§361⑤：只读展示；无池数据/无槽位时缺省）。 */
  local?: NodeLocalView | null
  /** 并行 worker 贡献度缩略（plan/worker-contribution-view W3b；缺省不画）。
   *
   *  ★ 2026-10-03（用户报障「rollout 节点与 ppo 节点混在一起，数据混乱」）：它现在供**两处**
   *  使用——两块**标题行里的合计读数**：采样块头（`SamplingBrief`）+ PPO 块头（`PpoBrief`），
   *  各带标签与单位，永不并排（2026-10-04 起 PPO 也压成一段，不再铺逐行列表；
   *  2026-11-09 用户：两块合计分别并入各自标题行，减少纵向占用）。
   *  此前一个按钮里同时塞两组（两种单位、两种分母并排）就是「混在一起」的来源。 */
  brief?: ContributionBrief | null
  /** 每台工作盘**此刻**在干什么（plan/dashboard-ppo-live-rows；缺省不画）。
   *
   *  ★ 它**不在** `brief` 里：首页整份 brief 与服务端 `/api/pool` 的投影逐字相等（守卫钉着），
   *  而这一块是时间敏感读数（谁在飞、谁下好了）。两者来自**同一拍**的 hub 观测，只是分栏装。
   *  ★ 2026-10-10：三段（计算中/已下载/下载中）只显示**在训课程**的内容 ⇒ 还要 `trainingCourses`。 */
  live?: PpoWorkerLiveView[] | null
  /** 在训课程（控制台 `trainingCourses`；见 `live` 的注释）。缺省 = 不过滤（旧视图不编事实）。 */
  trainingCourses?: readonly string[] | null
  onAction: (act: string, body: Record<string, unknown>) => void
  onMore: () => void
  /** 局域网只读视图：行无点击语义（编辑/启用/冒烟仅本机），悬停提示说明。 */
  readOnly?: boolean
  /** 探测列**还在后台**（服务端首帧 `probesPending`）：贡献数未知 ⇒ 画中性「探测中」，
   *  不画红「离线」（未知 ≠ 贡献 0）。见 `ConsoleStateView.probesPending`。 */
  probesPending?: boolean
  /** `/api/state` 每一拍的时间戳（`ConsoleStateView.time`）：非默认时间跨度的合计读数
   *  跟着服务端刷新节奏重取，不另立一套轮询。缺省 = 只在切换档位时取一次（测试/旧调用）。 */
  stateTick?: string
  /** 全局采样格式的当前值（`stateView.modes.samplingFmt`；缺省 = auto）。
   *  三档 toggle 渲染在采样块头「节点统计 ›」左边（2026-11-20 用户口径）。 */
  samplingFmt?: string
  /** 全局 epoch 倍数的当前值（`stateView.modes.epochMult`；`null`/缺省 = auto）。
   *  select 渲染在 **PPO 块头**（2026-12-02 用户口径），下一轮 PPO 生效。 */
  epochMult?: number | null
}

/** 全局采样格式三档（2026-11-20 用户：首页「采样格式：auto | full | replay」，缺省 auto）。
 *
 *  `auto` = 各课自己的 `corpus_fmt`；`full`/`replay` = 全局强制（训练侧每轮边界生效）：
 *  `replay` 省网络体积（网络差），`full` 省 PPO worker 重建语料的时间（网络好、样本不大）。
 *  与 `core/types.ts::SamplingFmtMode` 同域，写落 `rl.corpus_fmt_mode`。 */
const SAMPLING_FMT_OPTIONS = [
  { value: 'auto', label: 'auto' },
  { value: 'full', label: 'full' },
  { value: 'replay', label: 'replay' },
] as const
type SamplingFmtUI = (typeof SAMPLING_FMT_OPTIONS)[number]['value']
const SAMPLING_FMT_TITLE =
  '采样格式（全局，下一轮生效）：auto = 各课按自己的 corpus_fmt；' +
  'full = 传完整语料（省 PPO worker 重建时间，网络要好）；' +
  'replay = 只传回放（省网络体积，网络差时用）'

/** 全局 epoch 倍数（2026-12-02 用户：首页「PPO worker」块头的 select，缺省 auto）。
 *
 *  `auto` = 各课 notebook 的 `CFG.epoch_mult`；其它 = 全局覆盖（训练侧随每轮 PPO job 下发，
 *  worker 用它压过 notebook 起服务时的 `--epoch-mult`）。挡位与
 *  `core/types.ts::EPOCH_MULT_CHOICES` / python `EPOCH_MULT_CHOICES` 同源。
 *  注意 `1x` **不是** auto：auto 听 notebook，`1x` 是把 notebook 的值压成 1 遍。 */
const EPOCH_MULT_TITLE =
  'epoch 倍数（全局，下一轮 PPO 生效）：auto = 各课 notebook 的 CFG.epoch_mult；' +
  '其它 = 覆盖 notebook（每轮更新遍数 ×N；不改采样量/评估语料，也不用重启 notebook cell）'

/** 只读视图的节点行提示。 */
const RO_TITLE = '只读模式：节点编辑/冒烟仅限本机 localhost'

/** 合计读数的时间跨度默认档：**近 24 小时**滚动窗（2026-11-15 用户口径；也是首页 brief
 *  此前写死的窗口，换成 select 后默认值保持不变）。 */
const DEFAULT_BRIEF_WINDOW: PoolWindowKey = '24h'

/** 合计读数的时间跨度选择（用户指令 2026-11-15：在「采样合计」与「PPO 合计」前各放一枚，
 *  options 与节点统计页同档 `WINDOW_OPTIONS`）。
 *
 *  两枚选择器**互相独立**（同日用户追加：不要联动）：采样块切到「7 天」不会动 PPO 块，
 *  反之亦然——两种单位各有自己的时间口径。放在各自块头，读数 + 它的窗口始终在同一行。 */
function BriefWindowSelect({
  value,
  onChange,
  failed,
  label,
}: {
  value: PoolWindowKey
  onChange: (v: PoolWindowKey) => void
  failed: boolean
  label: string
}) {
  return (
    <select
      className="tc-sel tc-nodes__window"
      aria-label={label}
      title={
        failed
          ? '该时间跨度的合计读数加载失败：先不显示读数，避免拿另一窗口的数字冒充'
          : '该块合计读数的时间跨度（与节点统计页同档；两块各自独立）'
      }
      value={value}
      onChange={(e) => onChange((e.target as HTMLSelectElement).value as PoolWindowKey)}
    >
      {WINDOW_OPTIONS.map((o) => (
        <option key={o.key} value={o.key}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

/** 一块合计读数的时间跨度状态（采样 / PPO **各一份、互不联动**——2026-11-15 用户）。
 *
 *  默认档仍吃 `/api/state` 后台算好的 24h brief（零新增请求）；其它档按 `/api/pool?days=`
 *  的同一份窗口投影取。两块选了同一非默认档时，这里会各发一次同 URL 的请求——SWR 命中，
 *  毫秒级，且换来两套状态完全解耦，比共享缓存再拆错的代价小。 */
function useWindowBrief(
  defaultBrief: ContributionBrief | null,
  stateTick: string | undefined,
): {
  windowKey: PoolWindowKey
  brief: ContributionBrief | null
  failed: boolean
  setWindow: (v: PoolWindowKey) => void
} {
  const [windowKey, setWindowKey] = useState<PoolWindowKey>(DEFAULT_BRIEF_WINDOW)
  const [brief, setBrief] = useState<ContributionBrief | null>(null)
  const [failed, setFailed] = useState(false)

  /** 切档：先清掉上一档读数，绝不让新窗口标签配旧窗口数字。 */
  const setWindow = (v: PoolWindowKey): void => {
    if (v === windowKey) return
    setBrief(null)
    setFailed(false)
    setWindowKey(v)
  }

  useEffect(() => {
    if (windowKey === DEFAULT_BRIEF_WINDOW) {
      setBrief(null)
      setFailed(false)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const p = await fetchPool(false, windowKey)
        if (cancelled) return
        setBrief(p.contribution ? compactSummary(p.contribution, BRIEF_ALL, BRIEF_ALL) : null)
        setFailed(false)
      } catch {
        if (cancelled) return
        // 失败时不回退到另一窗口的旧数字：窗口标签与读数必须是同一口径。
        setBrief(null)
        setFailed(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [windowKey, stateTick])

  return {
    windowKey,
    brief: windowKey === DEFAULT_BRIEF_WINDOW ? (defaultBrief ?? null) : brief,
    failed,
    setWindow,
  }
}

/** 停用折叠行的计数文案。 */
export function disabledSummary(disabled: number): string {
  return `停用 ${disabled}`
}

/** 行的领域状态（2026-09-20 用户指令：**只由最近完成轮贡献 vs 并发数**判定，ping 出局）。 */
type RowState = 'healthy' | 'slow' | 'offline' | 'disabled' | 'probing'

function rowState(n: NodeView, probesPending?: boolean): RowState {
  if (!n.enabled) return 'disabled'
  // 首帧的贡献数还没探（`contribById` 空 ⇒ -1）：这是「未知」，不是「0 局」。
  if (probesPending && n.lastContrib < 0) return 'probing'
  return nodeHealth(n.lastContrib, n.concurrency)
}

/** 领域状态 → 语义档（原语只统一呈现，多对一映射留在面板）。 */
const STATE_TONE: Record<RowState, StatusTone> = {
  healthy: 'ok',
  slow: 'warn',
  offline: 'err',
  disabled: 'off',
  probing: 'off', // 灰环 = 中性/未知（不是红方「离线」）
}

/** 非健康态的行级 modifier（三重区分里的行级一重：颜色 + 形状 + 文案）。 */
const STATE_CLS: Record<RowState, string> = {
  healthy: '',
  slow: 'tc-row--slow',
  offline: '',
  disabled: 'tc-row--off',
  probing: '',
}

/** 「停用」是唯一上屏的状态词：它不是健康度（是 `enabled=false` 的**配置事实**），
 *  且停用行不出并发数——词与数字列是同一个位置，必须有一个说法。 */
const DISABLED_WORD = '停用'

/** 判据原文（悬停解释 = 把「贡献 vs 并发」当面写出来，颜色不是唯一信息载体）。 */
function judgeText(state: RowState, contrib: number, concurrency: number): string {
  const c = `最近完成轮贡献 ${contribNum(contrib)}`
  if (state === 'probing') return '探测中：后台正在探（还没出结果，不是离线）'
  if (state === 'slow') return `缓慢：${c} < 并发 ${concurrency}`
  if (state === 'offline') return offlineJudge(contrib, concurrency)
  if (state === 'healthy') return `健康：${c} ≥ 并发 ${concurrency}`
  return '停用（rl-config enabled = false）：不参与派发，也不探活。点开关即启用'
}

/** 贡献数（-1 = 无池数据，不冒充 0）。 */
function contribNum(v: number): string {
  return v > 0 ? String(v) : v === 0 ? '0' : '—'
}

/** 行内元信息文案：**只有那个数**（用户 2026-09-20：「不需要显示上轮字样，hover 时提示就好」）。
 *
 *  为什么删的是字样而不是整个数：行里的状态词（健康/缓慢/离线）已经由「贡献 vs 并发」判出来了，
 *  而**交了多少**仍是一个可区分的事实（缓慢的 6 与 1 是两回事）——数留、话去，口径归悬停。 */
function contribText(n: { lastContrib: number }): string {
  return contribNum(n.lastContrib)
}

/** 贡献数的口径说明（唯一来源：最近**完成**轮，rollout + eval 合计）。
 *
 *  行内不再写「上轮」⇒ 这句悬得把**数的含义 + 单位 + 缺失语义**全说完（悬停是它唯一的释义载体）。 */
function contribTitle(v: number): string {
  return `最近完成轮贡献 ${contribNum(v)} 局（rollout + eval 合计；进行中那一轮不计；— = 无池数据）`
}

/** 离线判据（**只进悬停**，用户 2026-09-20：行内不写「离线：…」）：
 *  「零交活」与「从来没池数据」是两回事（运维的下一步动作不同），所以两句文案分开 ——
 *  但它们始终只出现在悬停里（点 title + 元信息 title），行内那两格永远只是数。 */
function offlineJudge(contrib: number, need: number): string {
  if (contrib < 0) return '离线：无池数据（还没结算过这一轮）'
  return `离线：最近完成轮贡献 ${contrib} 局 < 并发 ${need}`
}

/** 单行节点（健康/缓慢/离线/停用共用；展开 = 并发编辑）。
 *
 *  导出理由与旧 `NodeEditPill` 同：行级断言（状态点形状/文案/开关在场）必须能单独渲染，
 *  否则每个用例都要先绕过「停用行默认折叠」才能碰到它。 */
export function NodeRow({
  n,
  open,
  draft,
  readOnly,
  onToggle,
  onDraft,
  onSave,
  onToggleEnabled,
  onSmoke,
  probesPending,
}: {
  n: NodeView
  /** 展开态（并发编辑详情）。 */
  open: boolean
  draft: string
  readOnly?: boolean
  /** 探测列还在后台（首帧）：贡献数未知 ⇒ 灰环「探测中」（不是红「离线」）。 */
  probesPending?: boolean
  onToggle: () => void
  onDraft: (v: string) => void
  onSave: () => void
  onToggleEnabled: (v: boolean) => void
  onSmoke: () => void
}) {
  const state = rowState(n, probesPending)
  const disabled = state === 'disabled'
  const judge = judgeText(state, n.lastContrib, n.concurrency)
  const toggler = (
    <Switch
      label={`${n.enabled ? '停用' : '启用'} ${n.id}`}
      checked={n.enabled}
      disabled={n.busy}
      onChange={onToggleEnabled}
    />
  )
  return (
    <StatusRow
      tone={STATE_TONE[state]}
      dotTitle={judge}
      name={n.id}
      // 并发数恒出（用户的判据是「贡献 vs 并发」，少了并发数就核对不了）；
      // 去掉旧的前缀 ✓——它把「并发数」误读成「在线数」。停用行改出状态词。
      value={disabled ? DISABLED_WORD : String(n.concurrency)}
      valueTitle={disabled ? judge : `并发数 ${n.concurrency}（判据：最近完成轮贡献 ≥ 它 ⇒ 健康）`}
      // 状态不写字（见文件头注）：四档元信息都只是那个数（离线也一样），判据全归悬停。
      meta={[
        {
          text: contribText(n),
          title: state === 'offline' || state === 'probing' ? judge : contribTitle(n.lastContrib),
        },
      ]}
      onToggle={onToggle}
      expanded={open}
      readOnly={readOnly}
      roTitle={readOnly ? RO_TITLE : undefined}
      ariaLabel={
        readOnly
          ? `${n.id}，${disabled ? DISABLED_WORD : `并发 ${n.concurrency}，${judge}`}（只读）`
          : `${n.id}，${disabled ? DISABLED_WORD : `并发 ${n.concurrency}，${judge}`}，点击展开并发编辑`
      }
      className={STATE_CLS[state]}
      actions={toggler}
      detail={
        <div className="tc-nodeedit">
          <label>
            <span className="tc-muted tc-small">并发</span>
            <input
              type="number"
              min={1}
              max={64}
              aria-label={`${n.id} 并发数`}
              value={draft}
              onInput={(e) => onDraft((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <button type="button" className="tc-btn tc-btn--sm" disabled={n.busy} onClick={onSave}>
            保存
          </button>
          <span className="tc-muted tc-small">1–64；保存写 rl-config，训练栈重启后生效</span>
          {n.enabled ? (
            <button
              type="button"
              className="tc-btn tc-btn--sm"
              disabled={n.busy}
              aria-label={`冒烟 ${n.id}`}
              title="对该节点跑一次冒烟（仅本机）"
              onClick={onSmoke}
            >
              冒烟
            </button>
          ) : null}
        </div>
      }
    />
  )
}

/** 本机直跑行（只读：无点击/编辑语义——启用与否由 rl-config `rl.local_slots` 决定）。
 *  `off` = 直跑未启用（slots = 0），并入「停用」折叠桶。 */
export function LocalRow({
  local,
  off,
  probesPending,
}: {
  local: NodeLocalView
  off?: boolean
  probesPending?: boolean
}) {
  const state: RowState = off
    ? 'disabled'
    : probesPending && local.lastContrib < 0
      ? 'probing'
      : nodeHealth(local.lastContrib, local.slots)
  const judge = judgeText(state, local.lastContrib, local.slots)
  return (
    <StatusRow
      tone={STATE_TONE[state]}
      dotTitle={off ? '本机直跑未启用（rl.local_slots = 0）' : judge}
      name="local"
      // 槽位数恒出（§361⑤ 的展示契约：本机直跑行只读展示槽位 + 贡献数）
      value={off ? DISABLED_WORD : `${local.slots}槽`}
      valueTitle={
        off
          ? '本机直跑未启用（rl-config rl.local_slots = 0）'
          : `本机直跑槽数（rl.local_slots；判据：最近完成轮贡献 ≥ 它 ⇒ 健康）`
      }
      // 状态不写字：与节点行同规（行内只有那个数，判据归悬停）
      meta={[
        {
          text: contribText(local),
          title: state === 'offline' ? judge : contribTitle(local.lastContrib),
        },
      ]}
      // 行级 modifier 与节点行同源（`tc-row--local` 是身份、`tc-row--slow/off` 是状态）
      className={`tc-row--local${STATE_CLS[state] ? ` ${STATE_CLS[state]}` : ''}`}
      ariaLabel={`本机直跑 ${local.slots} 槽，${off ? DISABLED_WORD : judge}`}
    />
  )
}

/** push 节点行（`gpu_push` / `offline_push`）——**只住 PPO 块**，绝不进采样块。
 *
 *  ★ 2026-11-02（用户报障：「push worker 节点还是混在了采样节点区域，如 colab-o 和 kaggleO」）：
 *  这两类条目与采样节点同住 rl-config 的 `nodes[]`，此前一律按采样行渲染 ⇒ 看着像「贡献 0 局的离线
 *  采样节点」，而它们根本不跑局。身份由能力键判（`nodeRole`），不由名字或 label 猜。
 *
 *  行内只给「身份 + 派发腿 + 并行度 + 启停」：
 *   · 状态点 = **可达性 / 启停**（不是「最近完成轮贡献 vs 并发」——局数对 job 侧没有意义，
 *     那正是用户看到的混乱来源）；
 *   · 值列 = `concurrency`（hub 允许这台机器同时在飞的 job 数；缺省 1 = 单 GPU 一次一份）；
 *   · 徽章 = 走了哪条派发腿（GPU push / 离线 push）——两条腿挑机器的键不同，必须能分开看。
 *  job 侧的数字在块头 `PpoBrief`（按 worker 归并），这里绝不复述一遍。 */
export function PushNodeRow({
  n,
  readOnly,
  onToggleEnabled,
}: {
  n: NodeView
  readOnly?: boolean
  onToggleEnabled: (v: boolean) => void
}) {
  const role = nodeRole(n)
  const label = role === 'offline_push' ? '离线 push' : 'GPU push'
  const on = n.enabled
  const tone: StatusTone = !on
    ? 'off'
    : n.online === false
      ? 'err'
      : n.online === true
        ? 'ok'
        : 'off'
  const dotTitle = !on
    ? '停用（rl-config enabled = false）：hub 不向它派单，也不探活'
    : n.online === false
      ? '探活超时：hub 这一拍找不到它'
      : n.online === true
        ? `在线（${label} 节点的探活面应答）`
        : '未探测'
  return (
    <StatusRow
      tone={tone}
      dotTitle={dotTitle}
      name={n.id}
      nameTitle={`${label} 节点：吃 PPO job（单位 = job），不跑采样局`}
      value={on ? `${n.concurrency} 并发` : DISABLED_WORD}
      valueTitle={
        on
          ? `并行度 ${n.concurrency}：hub 允许这台机器同时在飞的 job 数（rl-config concurrency）`
          : '停用（rl-config enabled = false）：不参与 push 派发'
      }
      badges={[
        {
          text: label,
          cls: `tc-badge tc-badge--push-${role === 'offline_push' ? 'off' : 'gpu'}`,
          title:
            role === 'offline_push'
              ? '能力键 offline_push：hub 的离线派发腿（自主云机整段任务）'
              : '能力键 gpu_push：hub 的 GPU 派发腿（逐轮 job）',
        },
      ]}
      ariaLabel={`${n.id}，${label}，${on ? `并行度 ${n.concurrency}` : DISABLED_WORD}；吃 PPO job，不跑采样局`}
      className={`tc-row--push${on ? '' : ' tc-row--off'}`}
      roTitle={readOnly ? RO_TITLE : undefined}
      actions={
        <Switch
          label={`${on ? '停用' : '启用'} ${n.id}`}
          checked={on}
          disabled={n.busy}
          onChange={onToggleEnabled}
        />
      }
    />
  )
}

export function NodePills({
  nodes,
  local,
  brief,
  live,
  trainingCourses,
  onAction,
  onMore,
  readOnly,
  probesPending,
  stateTick,
  samplingFmt,
  epochMult,
}: NodePillsProps) {
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [showDisabled, setShowDisabled] = useState(false)
  /** 两块合计各自的窗口状态（互不联动）：默认都是近 24 小时。 */
  const sampling = useWindowBrief(brief ?? null, stateTick)
  const ppo = useWindowBrief(brief ?? null, stateTick)
  /** 采样格式当前值：脏值/未提供一律按 auto（与 `resolveSamplingFmt` 同口径）。 */
  const fmt: SamplingFmtUI =
    samplingFmt === 'full' || samplingFmt === 'replay' ? samplingFmt : 'auto'
  /** epoch 倍数：脏值/未提供一律按 auto（与 `resolveEpochMult` 同口径）。 */
  const em =
    typeof epochMult === 'number' && EPOCH_MULT_CHOICES.includes(epochMult) ? epochMult : null

  // ★ 2026-11-02：先按**能力键**分家（`nodeRole`）——push 节点与采样节点同住 rl-config `nodes[]`，
  //   但单位（job / 局）与派发腿都不同，采样块的「贡献 vs 并发」判据对它们无意义。
  const pushNodes: NodeView[] = []
  const samplers: NodeView[] = []
  for (const n of nodes) (nodeRole(n) === 'sampler' ? samplers : pushNodes).push(n)

  // 三桶按健康度分（缓慢/离线始终展开——它们需要被看见）。
  const healthy: NodeView[] = []
  const slow: NodeView[] = []
  const offline: NodeView[] = []
  for (const n of samplers) {
    if (!n.enabled) continue
    // 「探测中」与「缓慢/离线」同样默认展开（它们都需要被看见），只是色/形中性。
    const h = rowState(n, probesPending)
    if (h === 'healthy') healthy.push(n)
    else if (h === 'slow') slow.push(n)
    else offline.push(n)
  }
  // 停用折叠桶**只收采样节点**（push 节点在自己的块里恒出：它们是「这台为什么没干活」的答案，
  // 折进采样块的桶里只会让人以为配置丢了）。
  const disabled = samplers.filter((n) => !n.enabled)
  // local：slots > 0 出在行内（同口径健康度）；slots = 0（直跑未启用）并入「停用」桶。
  const localLive = local && local.slots > 0 ? local : null
  const localOff = local != null && local.slots <= 0
  const disabledCount = disabled.length + (localOff ? 1 : 0)

  /** 行展开/收起（只读时不进入——`StatusRow` 也会挡，这里顺手不要制造无用的 draft）。 */
  const toggle = (n: NodeView): void => {
    if (readOnly) return
    if (editing === n.id) {
      setEditing(null)
      return
    }
    setEditing(n.id)
    setDraft(String(n.concurrency))
  }

  const saveConcurrency = (n: NodeView): void => {
    const num = Number(draft)
    if (Number.isInteger(num) && num >= 1 && num <= 64)
      onAction('setNodeConcurrency', { id: n.id, concurrency: num })
    setEditing(null)
  }

  const row = (n: NodeView) => (
    <NodeRow
      key={n.id}
      n={n}
      open={editing === n.id}
      draft={draft}
      readOnly={readOnly}
      onToggle={() => toggle(n)}
      onDraft={setDraft}
      onSave={() => saveConcurrency(n)}
      onToggleEnabled={(v) => onAction('setNodeEnabled', { id: n.id, enabled: v })}
      onSmoke={() => onAction('nodeSmoke', { id: n.id })}
      probesPending={probesPending}
    />
  )

  // PPO 块：有 push 节点（登记事实）或有 PPO 读数（贡献 / 在飞）就出——不画空壳标题，
  // 也不因为「这个窗口没有 job」就把已登记的 push 机器藏掉。
  // `ppo.brief` 一起判：切到其它时间跨度时读数会短暂为空，块不能因此在取数途中消失。
  const showPpo =
    pushNodes.length > 0 || brief != null || ppo.brief != null || (live != null && live.length > 0)

  return (
    <div className="tc-nodes" aria-label="节点">
      {/* 没有区块标题（2026-11-02 用户：「节点」标题去掉）：两块各有自己的块头，
          再包一层「节点」只是同一句话写两遍、白吃一行纵向。两块的口径说明移进块头
          `aria-label` / 悬停（见 `.tc-nodes__grouphd`）。 */}
      {/* 两块各自成块、样式不同（2026-11-02 用户：rollout 节点与 ppo push 节点要分开）：
          采样 = 蓝左侧条 + 淡底，PPO = 绿左侧条 + 淡绿底——身份先于读数被看见。 */}
      <section
        className="tc-nodes__group tc-nodes__group--rollout"
        aria-label="采样节点（rollout / eval）"
      >
        <div className="tc-nodes__grouphd">
          <b>采样节点</b>
          <span className="tc-muted tc-small">rollout / eval</span>
          {/* 时间跨度选择（2026-11-15 用户）：紧挨在「采样合计」前，只换窗口、不换人群/单位。
              与 PPO 块头那枚共用同一个档位。 */}
          <BriefWindowSelect
            value={sampling.windowKey}
            onChange={sampling.setWindow}
            failed={sampling.failed}
            label="采样块时间跨度"
          />
          {/* 采样合计并入块头（2026-11-09 用户）：与标题、单位同一行，不再在块尾单开一条。 */}
          <SamplingBrief brief={sampling.brief} />
          {sampling.failed ? (
            <span className="tc-errtext tc-small" title="不显示另一时间跨度的旧数字">
              合计读数加载失败
            </span>
          ) : null}
          {/* 全局采样格式（2026-11-20 用户）：紧贴「节点统计 ›」左边，缺省 auto。
              它是**全局**开关（不随课程变）——放在采样块头而不是课程卡里，正是因为它
              在「网络突然变差」时要能一眼找到、一键切走。 */}
          {/* 只读视图**不**物理禁用（只读是动作边界不是按钮状态，同区其余控件）：
              悬停提示说明「仅限本机」，真点击由服务端 403 + flash 兜底。 */}
          <span
            className="tc-muted tc-small"
            title={readOnly ? `${SAMPLING_FMT_TITLE}\n${RO_TITLE}` : SAMPLING_FMT_TITLE}
          >
            采样格式
          </span>
          <SegmentedControl<SamplingFmtUI>
            value={fmt}
            options={SAMPLING_FMT_OPTIONS}
            ariaLabel="采样格式（全局）"
            onChange={(v) => onAction('setSamplingFmt', { value: v })}
          />
          {/* 深链（全页唯一入口）：住采样块头右上角（2026-11-02 用户口径）——
              块里的读数都是纯展示，不各自带按钮。 */}
          <button
            type="button"
            className="tc-btn tc-btn--sm"
            onClick={onMore}
            title="节点统计：窗口内成功率 / 局数 / 耗时，以及 push worker 登记"
          >
            节点统计 ›
          </button>
        </div>
        {localLive ? <LocalRow local={localLive} probesPending={probesPending} /> : null}
        {healthy.map((n) => row(n))}
        {/* 缓慢/离线始终展开（用户指令：不要自动折叠）；仅停用可折叠。 */}
        {[...slow, ...offline].map((n) => row(n))}
        {disabledCount > 0 ? (
          <button
            type="button"
            className="tc-row tc-row--act tc-row--off"
            aria-expanded={showDisabled}
            aria-label={`${showDisabled ? '收起' : '展开'}停用节点`}
            title="停用（rl-config enabled=false 的节点 + 本机直跑未启用）：不参与派发也不探活，点开关即启用"
            onClick={() => setShowDisabled((v) => !v)}
          >
            <b>
              {showDisabled ? '▾' : '▸'} {disabledSummary(disabledCount)}
            </b>
          </button>
        ) : null}
        {showDisabled ? (
          <>
            {localOff && local ? <LocalRow local={local} off /> : null}
            {disabled.map((n) => row(n))}
          </>
        ) : null}
      </section>
      {showPpo ? (
        <section className="tc-nodes__group tc-nodes__group--ppo" aria-label="PPO worker（push）">
          <div className="tc-nodes__grouphd">
            <b>PPO worker</b>
            {/* 与采样块头**互不联动**：两块各选各的时间跨度。 */}
            <BriefWindowSelect
              value={ppo.windowKey}
              onChange={ppo.setWindow}
              failed={ppo.failed}
              label="PPO 块时间跨度"
            />
            {/* PPO 合计并入块头（2026-11-09 用户）：与「PPO worker」同一行，不再在登记行下面单开一条。 */}
            <PpoBrief brief={ppo.brief} />
            {ppo.failed ? (
              <span className="tc-errtext tc-small" title="不显示另一时间跨度的旧数字">
                合计读数加载失败
              </span>
            ) : null}
            {/* 全局 epoch 倍数（2026-12-02 用户）：住块头**右端**，与「节点统计」深链同一套
                `margin-left:auto` 口径。auto 听 notebook；非 auto 随每轮 job 下发压过
                notebook 的 `--epoch-mult`（改 notebook 要重启 cell，这个不用）。
                只读视图不物理禁用（与采样格式同口径：只读是动作边界，服务端 403 兜底）。 */}
            <span
              className="tc-nodes__epoch"
              title={readOnly ? `${EPOCH_MULT_TITLE}\n${RO_TITLE}` : EPOCH_MULT_TITLE}
            >
              <span className="tc-muted tc-small">epoch 倍数</span>
              <select
                className="tc-sel"
                aria-label="epoch 倍数（全局）"
                title={readOnly ? `${EPOCH_MULT_TITLE}\n${RO_TITLE}` : EPOCH_MULT_TITLE}
                value={em == null ? 'auto' : String(em)}
                onChange={(e) =>
                  onAction('setEpochMult', { value: (e.target as HTMLSelectElement).value })
                }
              >
                <option value="auto">auto</option>
                {EPOCH_MULT_CHOICES.map((n) => (
                  <option key={n} value={String(n)}>
                    {n}x
                  </option>
                ))}
              </select>
            </span>
          </div>
          {/* 登记行：谁在 push 池里、走哪条派发腿、启停（2026-11-02 起住这里，不再混进采样块）。 */}
          {pushNodes.map((n) => (
            <PushNodeRow
              key={n.id}
              n={n}
              readOnly={readOnly}
              onToggleEnabled={(v) => onAction('setNodeEnabled', { id: n.id, enabled: v })}
            />
          ))}
          {/* 合计已在块头；这里只留每台一行（谁在算哪一轮、下一轮下好了没）；只列在训课程
              （用户 2026-10-10）；空数组 ⇒ 一点都不渲染。 */}
          <PpoWorkerRows live={live ?? null} trainingCourses={trainingCourses ?? null} />
        </section>
      ) : null}
    </div>
  )
}

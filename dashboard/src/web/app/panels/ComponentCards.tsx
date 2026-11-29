/** ComponentCards.tsx — 组件卡：按族（服务 / 课程）分组的组件行。
 *
 *  2026-09-20（docs/dashboard-redesign.md P1）：行结构迁移到 `StatusRow` 原语——状态点、
 *  作用域/模式/执行面徽章、动作区、展开详情各归其位，不再手写一套 chip 布局。
 *  行为契约**逐条保留**：
 *  - 未启动：唯一「启动」（品牌色）；运行中：「停止」+ 冒烟/日志 小图标。
 *  - cloudflared：url / key 复制钮（复制点击不展开详情）。
 *  - TrainingLoop 的「启动」→ 打开 TrainLaunchModal（App 层）。
 *  - 启/停 pending 锁（§367）：点击先本地 disable，等状态切换完成或动作失败后解锁。
 *  - 只读视图：行不渲染交互角色，但动作键保持可点（服务端 403 兜底，§7 O1 已决）。
 */

import { useState } from 'preact/hooks'
import type { CodeSnapshotView, ComponentView, ConsoleStateView, PushFleetProbe } from '../../view'
import {
  cardFamilies,
  componentHover,
  componentName,
  fmtRel,
  fmtTs,
  pendingLockReleases,
} from '../../view'
import { CopyButton } from '../../components/CopyButton'
import { SectionHeader } from '../../components/SectionHeader'
import { StatusRow, type RowBadge } from '../../components/StatusRow'
import { useEffect } from 'preact/hooks'
import type { StatusTone } from '../../components/StatusDot'
import type { ActionResult } from '../lib/api-client'

export interface ComponentCardsProps {
  stateView: ConsoleStateView | null
  /** 返回 POST 结果——失败时卡立即解锁（状态不会切换，效果判定会永远等下去）。
   *  `steps` 是重启的步骤轨迹（卡内展开显示）。 */
  onAction: (act: string, body: Record<string, unknown>) => Promise<ActionResult>
  /** TrainingLoop 卡「启动」回调（App 打开模式弹窗）。 */
  onLaunchTrainer: () => void
  /** 当前查看课程（日志页链接带 ?course=，保持同课程查看）。 */
  course?: string
  /** 局域网只读视图：按钮保持正常外观，悬停给只读提示；真点击由服务端 403 + flash 兜底
   *  （物理禁用会让整个组件区看起来灰败破碎——只读是动作边界，不是按钮状态）。 */
  readOnly?: boolean
}

/** 只读视图的动作按钮悬停提示（局域网用户误点前的说明）。 */
const RO_TITLE = '只读模式：操作仅限本机 localhost'

/** push 执行面徽章（机群级，仅 trainer 行）：「这轮 PPO 会去哪」。
 *
 *  执行面不按课程配（课程与 worker 节点正交）：它是这一行的补充事实，
 *  数据源 = `stateView.pushFleet`（部署事实推出来，见 `stack/push-config.ts`）。
 *
 *  **pull 模式不出徽章**（用户 2026-09-20：去掉「dispatch→拉取」）——没有登记节点时
 *  「谁来领谁就跑」是**缺省态**，常年挂四个字只是噪声（它不随任何东西变化）；
 *  非 pull 才是**需要解释的部署决定**（东西被推去哪、推通了没有），所以只有它有徽章。
 *  「谁在跑这门课」那一问本就归节点行（登记事实 + 健康度），不靠这里重复。 */
function pushBadge(f: PushFleetProbe): RowBadge | null {
  if (f.mode === 'pull') return null
  const up = f.probes.filter((p) => p.healthy === true).length
  const down = f.probes.filter((p) => p.healthy === false).length
  const n = f.nodes
  const head = f.mode === 'hub-dispatch' ? `hub→${n} 台` : `直推→${n} 台`
  return {
    text: down > 0 ? `${head}·${down} 台不通` : up > 0 ? head : `${head}·未探`,
    cls: `tc-cc__push tc-cc__push--${f.mode}`,
    title: pushBadgeTitle(f),
  }
}

/** 徽章悬停详情：模式理由 / hub / 逐节点探活。 */
function pushBadgeTitle(f: PushFleetProbe): string {
  const lines = [`执行面：${f.text}`, f.detail]
  for (const p of f.probes) {
    const probe = p.healthy === true ? '通' : p.healthy === false ? '不通' : '未探（无鉴权键）'
    lines.push(`· ${p.id || '(未命名)'} ${p.url} — ${probe}`)
  }
  return lines.join('\n')
}

/** 快照锚种类 → 组件行 key：**谁建的快照就贴在谁那行**（锚 = 会话里最先声明快照的进程）。
 *  导出进程就是 `run_rl.py` 进程（plan/cluster-code-snapshot §3.4 ③）⇒ 与普通训练共用
 *  trainingLoop 行。认不出的种类**不猜**（徽章不贴）。 */
const SNAPSHOT_ROW_BY_ANCHOR: Record<string, string> = {
  hub: 'hubServer',
  trainer: 'trainingLoop',
  export: 'trainingLoop',
  run_rl: 'trainingLoop',
}

/** 集群代码快照徽章（plan/cluster-code-snapshot 的 P2；纯函数，导出以便单测）。
 *
 *  「本次集群会话跑的是哪份代码」——打包时机已上移到会话启动（重启才换，见 remote-transport §79），
 *  所以这枚徽章在会话期间是**常量**：它回答的不是「刚发生了什么」，而是「我这轮跑的是什么」。
 *  悬停给全量：zip 名 / 完整 sha256 / 打包时刻 / 锚（pid 存活与否）。 */
export function codeSnapshotBadge(
  snap: CodeSnapshotView | null | undefined,
  componentKey: string,
): RowBadge | null {
  if (!snap || SNAPSHOT_ROW_BY_ANCHOR[snap.anchorKind] !== componentKey) return null
  const anchor = `${snap.anchorKind}/pid=${snap.anchorPid}${snap.anchorAlive ? '' : '（锚已亡）'}`
  return {
    text: `code ${snap.sha12}`,
    cls: 'tc-cc__snap',
    title:
      `集群代码快照 ${snap.zip}——会话内全体课程共用这一份，**重启才换**\n` +
      `sha256 ${snap.sha256}\n` +
      `打包 ${fmtTs(snap.packedAtEpoch * 1000)}（${fmtRel(snap.packedAtEpoch * 1000)}）· 锚 ${anchor}` +
      (snap.anchorAlive
        ? ''
        : '\n锚已亡：下一个启动的 hub/trainer 会重打并成为新锚（内容寻址 ⇒ 同源码同 sha）'),
  }
}

/** 组件状态 → 语义档（领域映射留在本面板，原语不认识组件）。
 *
 *  running 且明确不健康 → warn；healthy=null（未探）不冒充绿——只对「无探测语义」的
 *  组件（trainingLoop/localWorker 服务端恒 true）出绿。cloudflared hub 不通时服务端
 *  会写 healthy=false → warn（2026-09-18）。busy 优先（动作进行中）。 */
/** 运行中但账本不认（plan/dashboard-orphan-adoption §4 的「未接管」）。
 *
 *  `managed === undefined` 一律当「已接管」：旧服务端（没这个字段）的 `running` 只可能是
 *  账本条目活着——把兼容性判断放在这里，行内就不必到处写三重条件。 */
function unmanaged(c: ComponentView): boolean {
  return c.status === 'running' && c.managed === false
}

function dotTone(c: ComponentView): StatusTone {
  if (c.busy) return 'warn'
  if (c.status === 'running') {
    if (c.healthy === false) return 'warn'
    // 未接管但可接管 = 好好的服务只是没登记（绿）；身份不明 = 需要人处理（黄）。
    return unmanaged(c) && c.adoptable !== true ? 'warn' : 'ok'
  }
  if (c.status === 'exited') return 'err'
  return 'off'
}

/** 状态点的悬停解释（颜色/形状不是唯一信息载体）。 */
function dotTitle(c: ComponentView): string {
  if (c.busy) return '动作进行中（启停/重启 pending）'
  if (c.status === 'running') {
    if (unmanaged(c)) return `running（未接管）— ${c.detail ?? '账本里没有它'}`
    return c.healthy === false ? 'running，但健康探测未通过' : 'running（进程存活）'
  }
  if (c.status === 'exited') return 'exited：登记仍在但进程已死'
  return 'stopped：无存活进程'
}

export function ComponentCards({
  stateView,
  onAction,
  onLaunchTrainer,
  course,
  readOnly,
}: ComponentCardsProps) {
  const [open, setOpen] = useState<string | null>(null)
  // §367：pending[key] = 点击时的 status；效果层在状态切换完成后移除（解锁）。
  const [pending, setPending] = useState<Record<string, string>>({})
  // 重启的步骤轨迹（每个键最近一次）：留在卡里而不是只闪一下浮层——「卡在哪一步」是
  // 排障的依据，而浮层 8s 就没了（重启失败的现场恰恰需要回头对账）。
  const [trace, setTrace] = useState<Record<string, string[]>>({})

  useEffect(() => {
    if (!stateView || Object.keys(pending).length === 0) return
    const statusOf = (key: string): string | undefined =>
      stateView.components.find((c) => c.key === key)?.status
    const released = pendingLockReleases(pending, statusOf)
    if (released.length === 0) return
    setPending((p) => {
      const next = { ...p }
      for (const k of released) delete next[k]
      return next
    })
  }, [stateView, pending])

  const release = (key: string): void =>
    setPending((p) => {
      if (p[key] === undefined) return p
      const next = { ...p }
      delete next[key]
      return next
    })

  /** 启/停/接管 统一入口：立即本地锁定（按钮随即 disable），等状态切换完成后由效果层解锁；
   *  POST 失败直接解锁（状态不会切换，效果层判定会永远等不到差异）；另设安全网——
   *  覆盖「幂等成功但状态不变」（registry/进程不一致的"已在运行"）等永不切换的角落。
   *  60s 大于任何组件动作耗时（hubServer 就绪等待上限 45s），不会在动作中途误解锁。 */
  const fire = (c: ComponentView, act: string, timeoutMs = 60_000): void => {
    setPending((p) => (p[c.key] !== undefined ? p : { ...p, [c.key]: c.status }))
    void onAction(act, { component: c.key }).then((r) => {
      if (!r.ok) release(c.key)
    })
    setTimeout(() => release(c.key), timeoutMs)
  }

  /** 一键重启（plan/dashboard-orphan-adoption §7）：确认框展示证据（PID/启动时间/身份判定），
   *  点确认 = 明确授权停旧起新。超时才强杀（`actions/restart.ts` 的契约）。 */
  const restart = (c: ComponentView): void => {
    const lines = [
      `重启 ${componentName(c.key)}？`,
      c.detail ?? '',
      c.pid ? `PID：${c.pid}` : '',
      c.startedAt ? `启动于：${fmtTs(c.startedAt)}` : '',
      c.key === 'trainingLoop'
        ? '共享 trainer：重启会停掉所有课程的训练（队列/账本不动，重启后继续领活）。'
        : '',
      c.key === 'hubServer' ? 'hub 重启：在飞租约失效，未完成的作业回池重新派发。' : '',
      '流程：停旧 → 等端口释放 → 起新 → 更新账本。',
    ].filter(Boolean)
    if (!window.confirm(lines.join('\n'))) return
    // 与 `fire` 同形，但只发**一次**请求（重启自己拿 steps，不能先 fire 再发一遍）。
    setPending((p) => (p[c.key] !== undefined ? p : { ...p, [c.key]: c.status }))
    setTrace((t) => ({ ...t, [c.key]: ['重启中…'] }))
    void onAction('restart', { component: c.key }).then((r) => {
      if (r.steps && r.steps.length > 0) {
        setTrace((t) => ({ ...t, [c.key]: r.steps! }))
        setOpen(c.key)
      }
      if (!r.ok) release(c.key)
    })
    setTimeout(() => release(c.key), 120_000)
  }

  if (!stateView) return null
  // 两族（R3-3）：服务（单例角色，与课程无关）vs 课程（卡片对象 = 当前查看的那门课）。
  // 分组与顺序都出自 view 层的 `cardFamilies`（成员资格 = 服务端给的 scope，不在这里按 key 猜）。
  const families = cardFamilies(stateView.components)

  return (
    <div className="tc-comps" aria-label="组件">
      {families.map((f) => (
        <div className={`tc-comps__group tc-comps__group--${f.id}`} key={f.id} data-family={f.id}>
          <SectionHeader title={f.title} hint={f.hint} sub />
          {f.rows.map((c) => {
            const isOpen = open === c.key
            const isRunning = c.status === 'running'
            const locked = c.busy || pending[c.key] !== undefined
            const toggle = (): void => setOpen(isOpen ? null : c.key)
            const logHref = `/log/${c.key}${course ? `?course=${encodeURIComponent(course)}` : ''}`
            // 行名 = **角色名**（用户指令 2026-09-20：trainingLoop→管事 / hubServer→门房 /
            // selfNode→采办 / cloudflared→跑腿 / localWorker→丹徒）。key 不再上屏（它留在
            // 悬停与 `/log/<key>` 里）——角色名是给人看的，key 是给机器对账的，两个问题。
            const roleName = componentName(c.key)
            const roleHover = componentHover(c.key)
            // 执行面徽章：贴在 trainer 卡上（「这轮 PPO 会去哪」只有这一个卡问得出口）。
            // 数据源是**机群级**事实（登记节点 + rl.hub_push + 探活），与当前查看的课程无关。
            const fleet = c.key === 'trainingLoop' ? (stateView.pushFleet ?? null) : null
            const badges: RowBadge[] = []
            // 作用域徽章（「共享」/「单例」）**不上屏**（2026-09-20 用户指令）：一族里每一行都
            // 同一个作用域，逐行重复等于噪声；族标题已经说了这件事。
            if (c.mode) badges.push({ text: c.mode, cls: 'tc-cc__mode' })
            // 接管事实（plan §7）：未接管但可接管 = 黄；身份不明 = 红——两者的按钮也不一样。
            if (unmanaged(c))
              badges.push({
                text: c.adoptable === true ? '未接管' : '身份不明',
                tone: c.adoptable === true ? 'y' : 'r',
                title: c.detail ?? undefined,
              })
            if (fleet) {
              const pb = pushBadge(fleet)
              if (pb) badges.push(pb)
            }
            // 集群代码快照（plan/cluster-code-snapshot 的 P2）：贴在建它的那个进程行上
            // （锚 = 会话里最先声明快照的进程）。认不出的 anchorKind **不猜**、不贴。
            const snapBadge = codeSnapshotBadge(stateView.codeSnapshot, c.key)
            if (snapBadge) badges.push(snapBadge)
            return (
              <StatusRow
                key={c.key}
                tone={dotTone(c)}
                dotTitle={dotTitle(c)}
                name={roleName}
                // 悬停 = 这个服务干什么用（用户指令 2026-09-20）+ key；没有角色名的 key 不出提示。
                nameTitle={roleHover || undefined}
                badges={badges}
                meta={
                  unmanaged(c) && c.pid
                    ? [
                        {
                          text: `PID ${c.pid}`,
                          title: c.detail ?? undefined,
                          mono: true,
                        },
                      ]
                    : []
                }
                onToggle={toggle}
                expanded={isOpen}
                readOnly={readOnly}
                roTitle={readOnly ? RO_TITLE : undefined}
                ariaLabel={
                  readOnly
                    ? `${c.label}（${c.key}，只读）`
                    : `${c.label}（${c.key}），${isOpen ? '点击收起日志详情' : '点击展开日志详情'}`
                }
                actions={
                  <>
                    {c.key === 'cloudflared' && (c.url || c.secret) ? (
                      // 截断展示 + 全量复制（title 留全量，复制钮拿全量）；复制点击不展开详情
                      // （动作区的点击已被 StatusRow 拦截冒泡）。
                      <span
                        role="group"
                        aria-label={
                          c.url && c.secret
                            ? '隧道 + auth key 复制钮'
                            : c.url
                              ? '隧道复制钮'
                              : 'auth key复制钮'
                        }
                      >
                        {c.url ? <CopyButton text={c.url} label="url" small /> : null}
                        {c.secret ? <CopyButton text={c.secret} label="key" small /> : null}
                      </span>
                    ) : null}
                    {c.status === 'exited' && c.error ? (
                      // §380：退出原因全文在日志详情/日志页；行内只放 ⚠ 入口。
                      <a
                        className="tc-cc__err-link"
                        href={logHref}
                        title={c.error}
                        aria-label={`${c.label} 退出原因：${c.error}`}
                      >
                        ⚠
                      </a>
                    ) : null}
                    {isRunning && unmanaged(c) ? (
                      // 运行中但账本不认它：能证明身份 ⇒ 「接管」（写账本、不重启）；
                      // 证明不了 ⇒ 只剩「重启」（先停旧再起新，全程不用命令行）。
                      <>
                        {c.adoptable === true ? (
                          <button
                            type="button"
                            className="tc-btn tc-btn--sm tc-btn--primary"
                            disabled={locked}
                            aria-label={`接管 ${c.label}`}
                            title={
                              readOnly ? RO_TITLE : '接管已在运行的实例：写账本，不重启、不丢作业'
                            }
                            onClick={() => fire(c, 'start')}
                          >
                            接管
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="tc-btn tc-btn--sm"
                          disabled={locked}
                          aria-label={`重启 ${c.label}`}
                          title={
                            readOnly ? RO_TITLE : '停旧 → 等端口释放 → 起新；只停身份校验过的进程'
                          }
                          onClick={() => restart(c)}
                        >
                          重启
                        </button>
                        <a
                          className="tc-iconbtn"
                          aria-label={`日志 ${c.label}`}
                          title={`${c.label} 的日志（独立页 /log/${c.key}）`}
                          href={logHref}
                        >
                          ≡
                        </a>
                      </>
                    ) : isRunning ? (
                      <>
                        <button
                          type="button"
                          className="tc-btn tc-btn--sm"
                          disabled={locked}
                          aria-label={`停止 ${c.label}`}
                          title={readOnly ? RO_TITLE : '停止该组件'}
                          onClick={() => fire(c, 'stop')}
                        >
                          停止
                        </button>
                        {c.key !== 'trainingLoop' ? (
                          <button
                            type="button"
                            className="tc-iconbtn"
                            disabled={locked}
                            aria-label={`冒烟 ${c.label}`}
                            title={readOnly ? RO_TITLE : '冒烟'}
                            onClick={() => void onAction('smoke', { component: c.key })}
                          >
                            ◎
                          </button>
                        ) : null}
                        {/* 全组件日志入口 = 这一行（2026-09-20 P3c：总览底部那个「日志入口全集」
                            面板已下线，它的轮询口径说明并入这里的 title——入口与说明住在同一处）。 */}
                        <a
                          className="tc-iconbtn"
                          aria-label={`日志 ${c.label}`}
                          title={
                            `${c.label} 的日志（独立页 /log/${c.key}）\n` +
                            '日志页自行轮询：跟随中 2s / 自动刷新 4s；上滚读历史不被拉回，滚回底部自动恢复跟随。'
                          }
                          href={logHref}
                        >
                          ≡
                        </a>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="tc-btn tc-btn--sm tc-btn--primary"
                        disabled={locked}
                        aria-label={`启动 ${c.label}`}
                        title={readOnly ? RO_TITLE : '启动该组件'}
                        onClick={
                          c.key === 'trainingLoop' ? onLaunchTrainer : () => fire(c, 'start')
                        }
                      >
                        启动
                      </button>
                    )}
                  </>
                }
                detailTitle="日志详情"
                detail={
                  <pre className="tc-cc__detail">
                    {[
                      trace[c.key] ? `restart:\n${(trace[c.key] ?? []).join('\n')}` : null,
                      c.detail ? `identity: ${c.detail}` : null,
                      c.error ? `exit-error: ${c.error}` : null,
                      c.log ? `log: ${c.log}` : null,
                      c.course ? `course: ${c.course}` : null,
                      c.mode ? `mode: ${c.mode}` : null,
                      c.url ? `endpoint: ${c.url}` : null,
                      c.pid ? `pid: ${c.pid}` : null,
                      c.logTail.length > 0 ? `tail:\n${c.logTail.join('\n')}` : null,
                    ]
                      .filter(Boolean)
                      .join('\n')}
                  </pre>
                }
              />
            )
          })}
        </div>
      ))}
    </div>
  )
}
